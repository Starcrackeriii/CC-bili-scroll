// node --test test/mcp-stdio-bridge.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { loadOrCreateLocalToken } from '../lib/local-auth.mjs'
import { DEFAULT_DAEMON_ENDPOINT, createMcpServer, startMcpHttpServer } from '../lib/mcp-server.mjs'
import { DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS, runStdioBridge } from '../lib/mcp-stdio-bridge.mjs'
import { main, resolveStdioBridgeConfig } from '../server/stdio-bridge.mjs'

const BRIDGE_SCRIPT = fileURLToPath(new URL('../server/stdio-bridge.mjs', import.meta.url))
const TOKEN = 'bridge-test-token-' + 'a'.repeat(40)
const WRONG_TOKEN = 'wrong-token-' + 'b'.repeat(40)
const IMAGE = { type: 'image', data: 'QUJD', mimeType: 'image/png' }

function bridgeTestDefinitions(calls = []) {
  return [
    {
      name: 'echo',
      description: 'Echo text',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1 } },
        required: ['text'],
        additionalProperties: false,
      },
      async handler(args, context) {
        calls.push({ args, context })
        return {
          content: [{ type: 'text', text: `echo:${args.text}` }],
          structuredContent: {
            ok: true,
            text: args.text,
            contextPrincipal: context.principal ?? null,
          },
          isError: false,
        }
      },
    },
    {
      name: 'fail_tool',
      description: 'Return a structured error',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async handler() {
        const structured = { ok: false, error: { code: 'blocked', message: 'not allowed' }, blocked: true }
        return {
          content: [{ type: 'text', text: JSON.stringify(structured) }],
          structuredContent: structured,
          isError: true,
        }
      },
    },
    {
      name: 'picture',
      description: 'Return an image block',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async handler() {
        return {
          content: [{ type: 'text', text: '{"ok":true}' }, IMAGE],
          structuredContent: { ok: true, images_available: true },
          isError: false,
        }
      },
    },
  ]
}

async function startResident(t, { context = { principal: 'host-owner' }, logger, token = TOKEN } = {}) {
  const calls = []
  const server = createMcpServer({ toolDefinitions: bridgeTestDefinitions(calls), context })
  const started = await startMcpHttpServer({
    server,
    token,
    host: '127.0.0.1',
    port: 0,
    logger,
  })
  t.after(() => started.close())
  return { calls, endpoint: started.url, started }
}

async function closedLoopbackPort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function makeHome(t, prefix = 'bili-bridge-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function settle(promise, ms = 3000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for bridge')), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(predicate, ms = 2000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(predicate(), 'condition was not met before timeout')
}

function inProcessStdio() {
  const toBridge = new PassThrough()
  const fromBridge = new PassThrough()
  const serverTransport = new StdioServerTransport(toBridge, fromBridge)

  let buffer = ''
  let onmessage
  let onerror
  let onclose
  const parentTransport = {
    get onmessage() { return onmessage },
    set onmessage(fn) { onmessage = fn },
    get onerror() { return onerror },
    set onerror(fn) { onerror = fn },
    get onclose() { return onclose },
    set onclose(fn) { onclose = fn },
    async start() {
      fromBridge.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          if (!line.trim()) continue
          try {
            onmessage?.(JSON.parse(line))
          } catch (error) {
            onerror?.(error)
          }
        }
      })
      fromBridge.on('error', (error) => onerror?.(error))
    },
    async send(message) {
      toBridge.write(JSON.stringify(message) + '\n')
    },
    async close() {
      toBridge.end()
      fromBridge.end()
      onclose?.()
    },
  }
  return { serverTransport, parentTransport }
}

function makeFakeUpstreamTransport(events) {
  let closed = false
  return {
    onmessage: undefined,
    onerror: undefined,
    onclose: undefined,
    async start() { events.push('upstream.start') },
    async send() {},
    async close() {
      if (closed) return
      closed = true
      events.push('upstream.close')
      this.onclose?.()
    },
  }
}

function makeFakeClient(events) {
  return {
    onclose: undefined,
    onerror: undefined,
    async connect(transport) {
      events.push('client.connect')
      this.transport = transport
      await transport.start?.()
    },
    getServerVersion() {
      return { name: 'fake-daemon', version: '1.0.0' }
    },
    async listTools() {
      events.push('client.listTools')
      return { tools: [] }
    },
    async callTool() {
      events.push('client.callTool')
      return { content: [], isError: false }
    },
    async close() {
      events.push('client.close')
      await this.transport?.close?.()
    },
  }
}

function makeControlledClient({ onCall } = {}) {
  const client = {
    onclose: undefined,
    onerror: undefined,
    lastListOptions: undefined,
    lastCall: undefined,
    async connect(transport) {
      this.transport = transport
      await transport.start?.()
    },
    getServerVersion() {
      return { name: 'controlled-daemon', version: '1.0.0' }
    },
    async listTools(_params, options) {
      client.lastListOptions = options
      return {
        tools: [{
          name: 'echo',
          description: 'Echo',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        }],
      }
    },
    async callTool(params, resultSchema, options) {
      client.lastCall = { params, resultSchema, options }
      if (onCall) return await onCall(params, options)
      return {
        content: [{ type: 'text', text: '{"ok":true}' }],
        structuredContent: { ok: true },
        isError: false,
      }
    },
    async close() {
      await this.transport?.close?.()
    },
  }
  return client
}

function makeFakeStdioTransport(events) {
  let resolveStarted
  const started = new Promise((resolve) => { resolveStarted = resolve })
  let closed = false
  return {
    started,
    onmessage: undefined,
    onerror: undefined,
    onclose: undefined,
    async start() {
      events.push('stdio.start')
      resolveStarted()
    },
    async send() {},
    async close() {
      if (closed) return
      closed = true
      events.push('stdio.close')
      this.onclose?.()
    },
  }
}

test('stdio bridge forwards tool list, calls, structured errors, and image content', async (t) => {
  const resident = await startResident(t)
  const { serverTransport, parentTransport } = inProcessStdio()
  const bridgePromise = runStdioBridge({
    endpoint: resident.endpoint,
    token: TOKEN,
    stdioTransportFactory: () => serverTransport,
  })
  const parent = new Client({ name: 'parent-agent', version: '0.0.0' })
  try {
    await parent.connect(parentTransport)
    assert.equal(parent.getServerVersion()?.name, 'awesome-bilibili-bot')

    const list = await parent.listTools()
    assert.deepEqual(list.tools.map((tool) => tool.name), ['echo', 'fail_tool', 'picture'])
    assert.equal(list.tools[0].inputSchema.required[0], 'text')

    const echo = await parent.callTool({ name: 'echo', arguments: { text: 'through-bridge' } })
    assert.equal(echo.isError, false)
    assert.deepEqual(echo.structuredContent, {
      ok: true,
      text: 'through-bridge',
      contextPrincipal: 'host-owner',
    })
    assert.equal(resident.calls.length, 1)
    assert.equal(resident.calls[0].context.principal, 'host-owner')

    const failed = await parent.callTool({ name: 'fail_tool', arguments: {} })
    assert.equal(failed.isError, true)
    assert.deepEqual(failed.structuredContent, {
      ok: false,
      error: { code: 'blocked', message: 'not allowed' },
      blocked: true,
    })

    const picture = await parent.callTool({ name: 'picture', arguments: {} })
    assert.equal(picture.isError, false)
    assert.deepEqual(picture.content[1], IMAGE)
    assert.equal(picture.structuredContent.images_available, true)

    const invalid = await parent.callTool({ name: 'echo', arguments: { text: 'x', principal: 'attacker' } })
    assert.equal(invalid.isError, true)
    assert.equal(invalid.structuredContent.error.code, 'invalid_input')
  } finally {
    await parent.close()
  }

  await settle(bridgePromise)

  // The resident server keeps serving after the stdio bridge disconnects.
  const response = await fetch(resident.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
  })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.deepEqual(payload.result.tools.map((tool) => tool.name), ['echo', 'fail_tool', 'picture'])
})

test('bridge applies configured upstream timeout and forwards progress notifications', async () => {
  let resolveProgress
  const progressReceived = new Promise((resolve) => { resolveProgress = resolve })
  const client = makeControlledClient({
    onCall: async (_params, options) => {
      if (typeof options?.onprogress === 'function') options.onprogress({ progress: 1, total: 3 })
      return { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true }, isError: false }
    },
  })
  const upstream = makeFakeUpstreamTransport([])
  const { serverTransport, parentTransport } = inProcessStdio()
  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstream,
    clientFactory: () => client,
    stdioTransportFactory: () => serverTransport,
    requestTimeoutMs: 123456,
  })
  const parent = new Client({ name: 'progress-parent', version: '0.0.0' })
  try {
    await parent.connect(parentTransport)
    await parent.listTools()
    assert.equal(client.lastListOptions.timeout, 123456)
    assert.equal(client.lastListOptions.resetTimeoutOnProgress, undefined)

    const result = await parent.callTool(
      { name: 'echo', arguments: {} },
      undefined,
      { onprogress: (progress) => resolveProgress(progress) },
    )
    assert.equal(result.isError, false)
    assert.equal(client.lastCall.options.timeout, 123456)
    assert.equal(client.lastCall.options.resetTimeoutOnProgress, true)
    assert.equal(typeof client.lastCall.options.onprogress, 'function')

    const progress = await Promise.race([
      progressReceived,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('progress notification was not forwarded')), 1000)
        timer.unref?.()
      }),
    ])
    assert.equal(progress.progress, 1)
    assert.equal(progress.total, 3)
  } finally {
    await parent.close()
  }
  await settle(bridgePromise)
})

test('bridge default upstream timeout exceeds the SDK 60s limit and validates requestTimeoutMs', async () => {
  assert.ok(DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS > 60000)
  assert.equal(DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS, 2_147_483_647)

  const client = makeControlledClient()
  const upstream = makeFakeUpstreamTransport([])
  const { serverTransport, parentTransport } = inProcessStdio()
  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstream,
    clientFactory: () => client,
    stdioTransportFactory: () => serverTransport,
  })
  const parent = new Client({ name: 'default-timeout-parent', version: '0.0.0' })
  try {
    await parent.connect(parentTransport)
    await parent.listTools()
    assert.equal(client.lastListOptions.timeout, DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS)
  } finally {
    await parent.close()
  }
  await settle(bridgePromise)

  for (const bad of [-5, Number.NaN, '60000']) {
    await assert.rejects(
      () => runStdioBridge({
        endpoint: 'http://127.0.0.1:39999/mcp',
        token: TOKEN,
        requestTimeoutMs: bad,
      }),
      /requestTimeoutMs/i,
    )
  }
})

test('parent cancellation aborts the upstream tool call and keeps the bridge alive', async () => {
  let resolveStarted
  const started = new Promise((resolve) => { resolveStarted = resolve })
  let callCount = 0
  let upstreamSignal
  const client = makeControlledClient({
    onCall: (_params, options) => {
      callCount++
      if (callCount > 1) {
        return Promise.resolve({
          content: [{ type: 'text', text: '{"ok":true}' }],
          structuredContent: { ok: true },
          isError: false,
        })
      }
      upstreamSignal = options?.signal
      resolveStarted(options)
      return new Promise((_resolve, reject) => {
        if (!options?.signal) {
          reject(new Error('missing upstream signal'))
          return
        }
        if (options.signal.aborted) {
          reject(new Error('already aborted'))
          return
        }
        options.signal.addEventListener('abort', () => reject(new Error('upstream aborted')), { once: true })
      })
    },
  })
  const upstream = makeFakeUpstreamTransport([])
  const { serverTransport, parentTransport } = inProcessStdio()
  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstream,
    clientFactory: () => client,
    stdioTransportFactory: () => serverTransport,
    requestTimeoutMs: 500000,
  })
  const parent = new Client({ name: 'cancel-parent', version: '0.0.0' })
  try {
    await parent.connect(parentTransport)
    const controller = new AbortController()
    const pending = parent.callTool({ name: 'echo', arguments: {} }, undefined, { signal: controller.signal })
    pending.catch(() => {})
    const options = await started
    assert.equal(options.timeout, 500000)
    assert.equal(typeof options.signal, 'object')
    controller.abort(new Error('parent cancelled'))
    await assert.rejects(pending)
    await waitFor(() => upstreamSignal?.aborted === true)
    assert.equal(upstreamSignal.aborted, true)

    const next = await parent.callTool({ name: 'echo', arguments: {} })
    assert.equal(next.isError, false)
    assert.equal(callCount, 2)
  } finally {
    await parent.close()
  }
  await settle(bridgePromise)
})

test('configured requestTimeoutMs bounds a slow real upstream call and cancels it', async (t) => {
  let started = false
  let aborted = false
  const slowDefinitions = [{
    name: 'slow',
    description: 'Slow tool',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, context) {
      started = true
      return await new Promise((resolve) => {
        const finish = () => {
          aborted = true
          resolve({
            content: [{ type: 'text', text: 'aborted' }],
            structuredContent: { ok: false },
            isError: true,
          })
        }
        if (context.signal?.aborted) {
          finish()
          return
        }
        context.signal?.addEventListener('abort', finish, { once: true })
      })
    },
  }]
  const upstreamServer = createMcpServer({
    toolDefinitions: slowDefinitions,
    context: ({ extra }) => ({ signal: extra?.signal }),
  })
  const [upstreamClientTransport, upstreamServerTransport] = InMemoryTransport.createLinkedPair()
  await upstreamServer.connect(upstreamServerTransport)
  t.after(async () => {
    try { await upstreamServer.close() } catch { /* ignore */ }
  })

  const { serverTransport, parentTransport } = inProcessStdio()
  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstreamClientTransport,
    stdioTransportFactory: () => serverTransport,
    requestTimeoutMs: 60,
  })
  const parent = new Client({ name: 'timeout-parent', version: '0.0.0' })
  try {
    await parent.connect(parentTransport)
    const startedAt = Date.now()
    await assert.rejects(
      () => parent.callTool({ name: 'slow', arguments: {} }),
      (error) => /timed out|timeout|failed/i.test(error.message),
    )
    assert.ok(Date.now() - startedAt < 2000)
    await waitFor(() => started)
    await waitFor(() => aborted)
    assert.equal(aborted, true)
  } finally {
    await parent.close()
  }
  await settle(bridgePromise)
})

test('bridge cleans up both transports when the parent stdio client disconnects', async () => {
  const events = []
  const client = makeFakeClient(events)
  const upstream = makeFakeUpstreamTransport(events)
  const stdio = makeFakeStdioTransport(events)

  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstream,
    clientFactory: () => client,
    stdioTransportFactory: () => stdio,
  })

  await stdio.started
  stdio.onclose?.()
  await settle(bridgePromise)

  assert.ok(events.includes('client.close'))
  assert.ok(events.includes('upstream.close'))
  assert.ok(events.includes('stdio.close'))
})

test('bridge rejects and cleans up when the daemon connection closes unexpectedly', async () => {
  const events = []
  const client = makeFakeClient(events)
  const upstream = makeFakeUpstreamTransport(events)
  const stdio = makeFakeStdioTransport(events)

  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstream,
    clientFactory: () => client,
    stdioTransportFactory: () => stdio,
  })

  await stdio.started
  assert.equal(typeof client.onclose, 'function')
  client.onclose()
  await assert.rejects(
    settle(bridgePromise),
    (error) => /daemon/i.test(error.message) && !error.message.includes(TOKEN),
  )

  assert.ok(events.includes('client.close'))
  assert.ok(events.includes('upstream.close'))
  assert.ok(events.includes('stdio.close'))
})

test('bridge rejects and cleans up when the daemon transport emits an error', async () => {
  const events = []
  const client = makeFakeClient(events)
  const upstream = makeFakeUpstreamTransport(events)
  const stdio = makeFakeStdioTransport(events)

  const bridgePromise = runStdioBridge({
    endpoint: 'http://127.0.0.1:39999/mcp',
    token: TOKEN,
    clientTransportFactory: () => upstream,
    clientFactory: () => client,
    stdioTransportFactory: () => stdio,
  })

  await stdio.started
  assert.equal(typeof client.onerror, 'function')
  client.onerror(new Error(`socket reset while using ${TOKEN}`))
  await assert.rejects(
    settle(bridgePromise),
    (error) => /daemon/i.test(error.message) && !error.message.includes(TOKEN),
  )

  assert.ok(events.includes('client.close'))
  assert.ok(events.includes('upstream.close'))
  assert.ok(events.includes('stdio.close'))
})

test('bridge reports daemon unavailable clearly without leaking the token', async () => {
  const port = await closedLoopbackPort()
  let stdioCreated = false
  await assert.rejects(
    () => runStdioBridge({
      endpoint: `http://127.0.0.1:${port}/mcp`,
      token: TOKEN,
      stdioTransportFactory: () => {
        stdioCreated = true
        return makeFakeStdioTransport([])
      },
    }),
    (error) => {
      assert.match(error.message, /daemon|reach|connect/i)
      assert.equal(error.message.includes(TOKEN), false)
      return true
    },
  )
  assert.equal(stdioCreated, false)
})

test('bridge rejects a wrong bearer token with a clear error and never logs tokens', async (t) => {
  const logs = []
  const logger = {
    info: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  }
  const resident = await startResident(t, { logger })
  let stdioCreated = false

  await assert.rejects(
    () => runStdioBridge({
      endpoint: resident.endpoint,
      token: WRONG_TOKEN,
      stdioTransportFactory: () => {
        stdioCreated = true
        return makeFakeStdioTransport([])
      },
    }),
    (error) => {
      assert.match(error.message, /token|reject|403|auth/i)
      assert.equal(error.message.includes(WRONG_TOKEN), false)
      assert.equal(error.message.includes(TOKEN), false)
      return true
    },
  )
  assert.equal(stdioCreated, false)
  const logText = JSON.stringify(logs)
  assert.equal(logText.includes(WRONG_TOKEN), false)
  assert.equal(logText.includes(TOKEN), false)
})

test('bridge validates endpoint and token before connecting', async () => {
  const cases = [
    [{ endpoint: 'not a url', token: TOKEN }, /endpoint|URL/i],
    [{ endpoint: 'http://example.com/mcp', token: TOKEN }, /loopback/i],
    [{ endpoint: 'http://user:secretpass@127.0.0.1:39999/mcp', token: TOKEN }, /endpoint/i],
    [{ endpoint: 'ftp://127.0.0.1/mcp', token: TOKEN }, /http/i],
    [{ endpoint: 'http://127.0.0.1:39999/mcp', token: '' }, /token/i],
    [{ endpoint: 'http://127.0.0.1:39999/mcp', token: 'has space' }, /token/i],
    [{ endpoint: 'http://127.0.0.1:39999/mcp' }, /token/i],
  ]
  for (const [options, pattern] of cases) {
    await assert.rejects(
      () => runStdioBridge(options),
      (error) => {
        assert.match(error.message, pattern)
        assert.equal(error.message.includes(TOKEN), false)
        assert.equal(error.message.includes('secretpass'), false)
        return true
      },
    )
  }
})

test('stdio bridge modules do not import automation or scheduler services', () => {
  const bridgeSource = readFileSync(new URL('../lib/mcp-stdio-bridge.mjs', import.meta.url), 'utf8')
  const wrapperSource = readFileSync(BRIDGE_SCRIPT, 'utf8')
  const importSpecifiers = (source) =>
    [...source.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((match) => match[1])
  for (const source of [bridgeSource, wrapperSource]) {
    for (const specifier of importSpecifiers(source)) {
      assert.equal(/automation|duty-agent|scheduler|bilibili-core/i.test(specifier), false, `unexpected import ${specifier}`)
    }
    assert.equal(/createAutomationService|automationService/.test(source), false)
  }
})

test('server/stdio-bridge resolves endpoint and token from env/appHome without printing the token', (t) => {
  const home = makeHome(t)
  const token = loadOrCreateLocalToken({ appHome: home })

  const defaults = resolveStdioBridgeConfig({ env: { BILI_DUTY_HOME: home } })
  assert.equal(defaults.endpoint, DEFAULT_DAEMON_ENDPOINT)
  assert.equal(typeof defaults.endpoint, 'string')
  assert.equal(defaults.token, token)

  const explicit = resolveStdioBridgeConfig({
    env: {
      BILI_DUTY_HOME: home,
      BILI_DAEMON_URL: 'http://127.0.0.1:41234/custom-mcp',
      BILI_DAEMON_TOKEN: 'env-token-1234567890',
    },
  })
  assert.equal(explicit.endpoint, 'http://127.0.0.1:41234/custom-mcp')
  assert.equal(explicit.token, 'env-token-1234567890')
})

test('server/stdio-bridge main returns non-zero and redacts the token when the daemon is unavailable', async () => {
  const port = await closedLoopbackPort()
  const secret = 'wrapper-secret-token-' + 'x'.repeat(40)
  const chunks = []
  const stderr = {
    write(chunk) {
      chunks.push(String(chunk))
      return true
    },
  }
  const code = await main({
    env: {
      BILI_DAEMON_URL: `http://127.0.0.1:${port}/mcp`,
      BILI_DAEMON_TOKEN: secret,
    },
    stderr,
  })
  const text = chunks.join('')
  assert.equal(code, 1)
  assert.match(text, /daemon/i)
  assert.equal(text.includes(secret), false)
})

test('spawned stdio bridge exits non-zero with a clear error when the daemon is unavailable', async (t) => {
  const home = makeHome(t)
  const token = loadOrCreateLocalToken({ appHome: home })
  const port = await closedLoopbackPort()

  const env = { ...process.env, BILI_DAEMON_URL: `http://127.0.0.1:${port}/mcp`, BILI_DUTY_HOME: home }
  delete env.BILI_DAEMON_TOKEN

  const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('bridge process did not exit'))
    }, 5000)
    timer.unref?.()
    child.on('error', reject)
    child.on('close', (exitCode) => {
      clearTimeout(timer)
      resolve(exitCode)
    })
  })

  assert.equal(code, 1)
  assert.equal(stdout.trim(), '')
  assert.match(stderr, /daemon/i)
  assert.equal(stderr.includes(token), false)
})

test('spawned stdio bridge runs when invoked through a symlinked directory', async (t) => {
  const home = makeHome(t)
  const token = loadOrCreateLocalToken({ appHome: home })
  const linkRoot = makeHome(t, 'bili-bridge-link-')
  const realServerDir = fileURLToPath(new URL('../server', import.meta.url))
  const linkedServerDir = join(linkRoot, 'server')
  try {
    symlinkSync(realServerDir, linkedServerDir, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`directory symlink unavailable: ${error.code}`)
      return
    }
    throw error
  }
  const linkedScript = join(linkedServerDir, 'stdio-bridge.mjs')
  const port = await closedLoopbackPort()
  const env = { ...process.env, BILI_DAEMON_URL: `http://127.0.0.1:${port}/mcp`, BILI_DUTY_HOME: home }
  delete env.BILI_DAEMON_TOKEN

  const child = spawn(process.execPath, [linkedScript], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('symlinked bridge process did not exit'))
    }, 5000)
    timer.unref?.()
    child.on('error', reject)
    child.on('close', (exitCode) => {
      clearTimeout(timer)
      resolve(exitCode)
    })
  })

  // Without canonicalizing argv[1] and import.meta.url the wrapper silently exits 0.
  assert.equal(code, 1)
  assert.equal(stdout.trim(), '')
  assert.match(stderr, /daemon/i)
  assert.equal(stderr.includes(token), false)
})

test('spawned stdio bridge serves MCP over stdio using the appHome token', async (t) => {
  const home = makeHome(t)
  const token = loadOrCreateLocalToken({ appHome: home })
  const resident = await startResident(t, { token })

  const env = { ...process.env, BILI_DAEMON_URL: resident.endpoint, BILI_DUTY_HOME: home }
  delete env.BILI_DAEMON_TOKEN

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE_SCRIPT],
    env,
    stderr: 'pipe',
  })
  const stderrChunks = []
  transport.stderr?.on('data', (chunk) => stderrChunks.push(String(chunk)))

  const client = new Client({ name: 'spawn-test', version: '0.0.0' })
  try {
    await client.connect(transport)
    const list = await client.listTools()
    assert.deepEqual(list.tools.map((tool) => tool.name), ['echo', 'fail_tool', 'picture'])
    const result = await client.callTool({ name: 'echo', arguments: { text: 'from-child' } })
    assert.equal(result.isError, false)
    assert.equal(result.structuredContent.text, 'from-child')
    assert.equal(resident.calls.length, 1)
  } finally {
    await client.close()
  }

  const stderr = stderrChunks.join('')
  assert.equal(stderr.includes(token), false)
  assert.equal(stderr.includes(TOKEN), false)
})
