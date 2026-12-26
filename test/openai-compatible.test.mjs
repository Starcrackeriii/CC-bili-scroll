// node --test test/openai-compatible.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ProviderError,
  createOpenAICompatibleProvider,
} from '../lib/provider/openai-compatible.mjs'

const SECRET = 'sk-test-secret-key-do-not-print-123456'

const BASE = {
  baseUrl: 'https://api.example.test/v1',
  model: 'test-model',
  apiKey: SECRET,
}

function jsonResponse(body, { status = 200 } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  }
}

function completion({
  content = null,
  toolCalls,
  usage,
} = {}) {
  const message = { role: 'assistant', content }
  if (toolCalls) message.tool_calls = toolCalls
  const body = { id: 'chatcmpl-1', choices: [{ index: 0, message, finish_reason: 'stop' }] }
  if (usage !== undefined) body.usage = usage
  return body
}

function captureFetch(response) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return typeof response === 'function' ? response(url, init) : response
  }
  return { calls, fetchImpl }
}

function makeProvider(fetchImpl, extra = {}) {
  return createOpenAICompatibleProvider({ ...BASE, fetchImpl, ...extra })
}

async function assertNoSecretLeak(fn) {
  const logs = []
  const original = {}
  for (const method of ['log', 'error', 'warn', 'info', 'debug']) {
    original[method] = console[method]
    console[method] = (...args) => logs.push(args.map(String).join(' '))
  }
  try {
    const result = await fn()
    const serialized = logs.join('\n')
    assert.equal(serialized.includes(SECRET), false, 'secret must never be logged')
    return result
  } finally {
    for (const method of Object.keys(original)) console[method] = original[method]
  }
}

test('capabilities: tools on, parallel tool calls off, images opt-in default false', () => {
  const provider = makeProvider(async () => jsonResponse(completion({ content: 'ok' })))
  assert.deepEqual(provider.capabilities(), { tools: true, images: false, parallelToolCalls: false })

  const withImages = makeProvider(async () => jsonResponse(completion()), { supportsImages: true })
  assert.deepEqual(withImages.capabilities(), { tools: true, images: true, parallelToolCalls: false })
})

test('creating a provider without an API key throws ProviderError', () => {
  assert.throws(
    () => createOpenAICompatibleProvider({ ...BASE, apiKey: '' }),
    (err) => err instanceof ProviderError && err.code === 'missing_api_key',
  )
  assert.throws(
    () => createOpenAICompatibleProvider({ ...BASE, apiKey: '   ' }),
    (err) => err instanceof ProviderError && err.code === 'missing_api_key',
  )
  assert.throws(
    () => createOpenAICompatibleProvider({ ...BASE, apiKey: undefined }),
    (err) => err instanceof ProviderError && err.code === 'missing_api_key',
  )
})

test('rejects invalid baseUrl and empty model', () => {
  assert.throws(
    () => createOpenAICompatibleProvider({ ...BASE, baseUrl: 'not a url' }),
    (err) => err instanceof ProviderError && err.code === 'invalid_config',
  )
  assert.throws(
    () => createOpenAICompatibleProvider({ ...BASE, baseUrl: 'ftp://example.test' }),
    (err) => err instanceof ProviderError && err.code === 'invalid_config',
  )
  assert.throws(
    () => createOpenAICompatibleProvider({ ...BASE, model: '  ' }),
    (err) => err instanceof ProviderError && err.code === 'invalid_config',
  )
})

test('text completion: normalizes URL, sends expected JSON payload, returns normalized result', async () => {
  const { calls, fetchImpl } = captureFetch(
    jsonResponse(completion({
      content: 'hello world',
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    })),
  )
  const provider = makeProvider(fetchImpl, { baseUrl: 'https://api.example.test/v1///' })

  const result = await assertNoSecretLeak(() => provider.complete({
    messages: [
      { role: 'system', content: 'you are helpful' },
      { role: 'user', content: 'hi' },
    ],
    tools: [
      {
        name: 'search',
        description: 'search things',
        parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      },
    ],
  }))

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.example.test/v1/chat/completions')
  assert.equal(calls[0].init.method, 'POST')
  assert.ok(
    calls[0].init.headers.Authorization === `Bearer ${SECRET}`,
    'Authorization header carries the bearer key',
  )
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')

  const payload = JSON.parse(calls[0].init.body)
  assert.equal(payload.model, 'test-model')
  assert.equal(payload.stream, false)
  assert.deepEqual(payload.messages, [
    { role: 'system', content: 'you are helpful' },
    { role: 'user', content: 'hi' },
  ])
  assert.deepEqual(payload.tools, [
    {
      type: 'function',
      function: {
        name: 'search',
        description: 'search things',
        parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      },
    },
  ])
  assert.equal(payload.tool_choice, 'auto')

  assert.deepEqual(result, {
    assistantMessage: 'hello world',
    toolCalls: [],
    usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
  })
})

test('baseUrl already ending in /chat/completions is not appended twice', async () => {
  const { calls, fetchImpl } = captureFetch(jsonResponse(completion({ content: 'ok' })))
  const provider = makeProvider(fetchImpl, { baseUrl: 'https://api.example.test/v1/chat/completions' })
  await provider.complete({ messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(calls[0].url, 'https://api.example.test/v1/chat/completions')
})

test('one tool call: parses JSON arguments into an object', async () => {
  const { calls, fetchImpl } = captureFetch(
    jsonResponse(completion({
      content: '',
      toolCalls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'search', arguments: '{"q":"bilibili"}' },
      }],
    })),
  )
  const provider = makeProvider(fetchImpl)
  const result = await provider.complete({
    messages: [{ role: 'user', content: 'search' }],
    tools: [{ name: 'search', description: 's', parameters: { type: 'object' } }],
  })

  assert.deepEqual(result.toolCalls, [
    { id: 'call_1', name: 'search', arguments: { q: 'bilibili' } },
  ])
  assert.equal(result.assistantMessage, '')
  assert.ok(calls.length === 1)
})

test('multiple tool calls are preserved in order', async () => {
  const { fetchImpl } = captureFetch(
    jsonResponse(completion({
      content: null,
      toolCalls: [
        { id: 'call_1', type: 'function', function: { name: 'a', arguments: '{"x":1}' } },
        { id: 'call_2', type: 'function', function: { name: 'b', arguments: '{}' } },
        { id: 'call_3', type: 'function', function: { name: 'c', arguments: '{"s":"hi"}' } },
      ],
    })),
  )
  const provider = makeProvider(fetchImpl)
  const result = await provider.complete({ messages: [{ role: 'user', content: 'go' }] })
  assert.deepEqual(result.toolCalls, [
    { id: 'call_1', name: 'a', arguments: { x: 1 } },
    { id: 'call_2', name: 'b', arguments: {} },
    { id: 'call_3', name: 'c', arguments: { s: 'hi' } },
  ])
  assert.equal(result.assistantMessage, '')
})

test('usage normalization: absent usage returns zeroes and missing total is derived', async () => {
  const { fetchImpl } = captureFetch(jsonResponse(completion({ content: 'ok' })))
  const provider = makeProvider(fetchImpl)
  const noUsage = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(noUsage.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

  const { fetchImpl: fetch2 } = captureFetch(
    jsonResponse(completion({
      content: 'ok',
      usage: { prompt_tokens: 4, completion_tokens: 6 },
    })),
  )
  const p2 = makeProvider(fetch2)
  const derived = await p2.complete({ messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(derived.usage, { inputTokens: 4, outputTokens: 6, totalTokens: 10 })
})

test('usage normalization preserves prompt cache hit/miss tokens', async () => {
  const { fetchImpl } = captureFetch(
    jsonResponse(completion({
      content: 'ok',
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_cache_hit_tokens: 64,
        prompt_cache_miss_tokens: 36,
      },
    })),
  )
  const p = makeProvider(fetchImpl)
  const result = await p.complete({ messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(result.usage, {
    inputTokens: 100,
    outputTokens: 10,
    totalTokens: 110,
    cacheHitTokens: 64,
    cacheMissTokens: 36,
  })
})

test('normalized assistant tool-call and tool result messages map to OpenAI format', async () => {
  const { calls, fetchImpl } = captureFetch(jsonResponse(completion({ content: 'done' })))
  const provider = makeProvider(fetchImpl)
  await provider.complete({
    messages: [
      { role: 'user', content: 'find it' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_1', name: 'search', arguments: { q: 'cats' } }],
      },
      { role: 'tool', toolCallId: 'call_1', name: 'search', content: { ok: true, items: [1] } },
    ],
  })
  const payload = JSON.parse(calls[0].init.body)
  assert.deepEqual(payload.messages, [
    { role: 'user', content: 'find it' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'search', arguments: '{"q":"cats"}' },
      }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true,"items":[1]}' },
  ])
})

test('invalid message role rejects with TypeError before calling fetch', async () => {
  let called = false
  const provider = makeProvider(async () => { called = true; return jsonResponse(completion()) })
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'tool-result', content: 'x' }] }),
    TypeError,
  )
  assert.equal(called, false)
})

test('HTTP error contains status and a bounded, redacted provider message', async () => {
  const longDetail = `bad key ${SECRET} ` + 'x'.repeat(5000)
  const { fetchImpl } = captureFetch(
    jsonResponse({ error: { message: longDetail } }, { status: 401 }),
  )
  const provider = makeProvider(fetchImpl)
  await assertNoSecretLeak(async () => {
    await assert.rejects(
      () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.code, 'http_error')
        assert.equal(err.status, 401)
        assert.match(err.message, /401/)
        assert.equal(err.message.includes(SECRET), false)
        assert.equal(err.message.includes('[redacted]'), true)
        assert.ok(err.message.length < 600, 'provider message must be bounded')
        assert.equal(err.message.includes('Authorization'), false)
        assert.equal(err.stack.includes(SECRET), false)
        return true
      },
    )
  })
})

test('HTTP error with non-JSON body still yields a status error', async () => {
  const { fetchImpl } = captureFetch(jsonResponse('upstream exploded', { status: 503 }))
  const provider = makeProvider(fetchImpl)
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    (err) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.code, 'http_error')
      assert.equal(err.status, 503)
      assert.match(err.message, /503/)
      assert.match(err.message, /upstream exploded/)
      return true
    },
  )
})

test('network failure maps to a ProviderError without leaking the key', async () => {
  const provider = makeProvider(async () => {
    throw new TypeError('fetch failed')
  })
  await assertNoSecretLeak(async () => {
    await assert.rejects(
      () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.code, 'network_error')
        assert.equal(err.message.includes(SECRET), false)
        return true
      },
    )
  })
})

test('abort: already-aborted signal errors without calling fetch', async () => {
  const controller = new AbortController()
  controller.abort()
  let called = false
  const provider = makeProvider(async () => { called = true; return jsonResponse(completion()) })
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal }),
    (err) => err instanceof ProviderError && err.code === 'aborted',
  )
  assert.equal(called, false)
})

test('abort: abort during fetch maps AbortError to ProviderError code aborted', async () => {
  const controller = new AbortController()
  const provider = makeProvider(async (url, init) => {
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        reject(err)
      })
      controller.abort()
    })
  })
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal }),
    (err) => err instanceof ProviderError && err.code === 'aborted',
  )
})

test('abort during response body read maps to aborted', async () => {
  const controller = new AbortController()
  const provider = makeProvider(async () => ({
    ok: true,
    status: 200,
    text: async () => {
      controller.abort()
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    },
  }))
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal }),
    (err) => err instanceof ProviderError && err.code === 'aborted',
  )
})

test('malformed response JSON throws ProviderError', async () => {
  const { fetchImpl } = captureFetch(jsonResponse('{not valid json'))
  const provider = makeProvider(fetchImpl)
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof ProviderError && err.code === 'invalid_response',
  )
})

test('missing choices or choice.message throws ProviderError', async () => {
  for (const body of [
    {},
    { choices: [] },
    { choices: [{}] },
    { choices: [{ message: null }] },
    { choices: [{ message: 'not an object' }] },
    { choices: [{ message: { role: 'assistant', content: 42 } }] },
  ]) {
    const { fetchImpl } = captureFetch(jsonResponse(body))
    const provider = makeProvider(fetchImpl)
    await assert.rejects(
      () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof ProviderError && err.code === 'invalid_response',
      `expected invalid_response for ${JSON.stringify(body)}`,
    )
  }
})

test('malformed tool call arguments JSON throws ProviderError', async () => {
  const { fetchImpl } = captureFetch(
    jsonResponse(completion({
      content: '',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{bad' } }],
    })),
  )
  const provider = makeProvider(fetchImpl)
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof ProviderError && err.code === 'malformed_tool_arguments',
  )
})

test('tool call arguments that parse to non-object JSON throw ProviderError', async () => {
  const { fetchImpl } = captureFetch(
    jsonResponse(completion({
      content: '',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '[1,2]' } }],
    })),
  )
  const provider = makeProvider(fetchImpl)
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof ProviderError && err.code === 'malformed_tool_arguments',
  )
})

test('tool call with missing id or function name throws ProviderError invalid_response', async () => {
  for (const toolCall of [
    { type: 'function', function: { name: 'search', arguments: '{}' } },
    { id: 'call_1', type: 'function', function: { arguments: '{}' } },
    { id: 'call_1', type: 'function' },
  ]) {
    const { fetchImpl } = captureFetch(jsonResponse(completion({ content: '', toolCalls: [toolCall] })))
    const provider = makeProvider(fetchImpl)
    await assert.rejects(
      () => provider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof ProviderError && err.code === 'invalid_response',
    )
  }
})

test('tools are omitted from the payload when none are supplied', async () => {
  const { calls, fetchImpl } = captureFetch(jsonResponse(completion({ content: 'ok' })))
  const provider = makeProvider(fetchImpl)
  await provider.complete({ messages: [{ role: 'user', content: 'hi' }] })
  const payload = JSON.parse(calls[0].init.body)
  assert.equal('tools' in payload, false)
  assert.equal('tool_choice' in payload, false)
})

test('multimodal user content: forwards text and base64 image parts when images are enabled', async () => {
  const { calls, fetchImpl } = captureFetch(jsonResponse(completion({ content: 'seen' })))
  const provider = makeProvider(fetchImpl, { supportsImages: true })
  const messages = [
    { role: 'system', content: 'judge video frames' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is in these frames?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,d29ybGQ=' } },
      ],
    },
  ]
  const result = await provider.complete({ messages })
  assert.equal(result.assistantMessage, 'seen')
  assert.equal(calls.length, 1)
  const payload = JSON.parse(calls[0].init.body)
  assert.deepEqual(payload.messages, [
    { role: 'system', content: 'judge video frames' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is in these frames?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,d29ybGQ=' } },
      ],
    },
  ])
})

test('image content parts are rejected before fetch when provider images are disabled', async () => {
  let called = false
  const provider = makeProvider(async () => { called = true; return jsonResponse(completion()) })
  await assert.rejects(
    () => provider.complete({
      messages: [{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }],
      }],
    }),
    (err) => err instanceof ProviderError && err.code === 'images_unsupported',
  )
  assert.equal(called, false)
})

test('malformed user content parts and non-data image URLs are rejected before fetch', async () => {
  let called = false
  const provider = makeProvider(async () => { called = true; return jsonResponse(completion()) }, { supportsImages: true })
  const badParts = [
    [{ type: 'image_url', image_url: { url: 'https://evil.example.test/x.png' } }],
    [{ type: 'image_url', image_url: { url: 'data:text/html;base64,aGVsbG8=' } }],
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,not base64!!' } }],
    [{ type: 'text', text: 42 }],
    [{ type: 'video', url: 'x' }],
    ['not a part'],
  ]
  for (const content of badParts) {
    await assert.rejects(
      () => provider.complete({ messages: [{ role: 'user', content }] }),
      TypeError,
      JSON.stringify(content),
    )
  }
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: ['not', 'an', 'object'] }] }),
    TypeError,
  )
  assert.equal(called, false)
})
