// node --test test/mcp-server.test.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createToolDefinitions, REQUIRED_TOOL_NAMES } from '../lib/mcp-tool-definitions.mjs'
import {
  createMcpHttpHandler,
  createMcpServer,
  DEFAULT_MCP_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_MCP_PORT,
  startMcpHttpServer,
} from '../lib/mcp-server.mjs'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

const BV = 'BV1' + 'a'.repeat(9)
const TOKEN = 'test-token-' + 'a'.repeat(50)

function echoDefinitions(calls = []) {
  return [
    {
      name: 'echo',
      description: 'Echo text back',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 20 },
          count: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async handler(args, context) {
        calls.push({ args, context })
        return {
          content: [{ type: 'text', text: `echo:${args.text}` }],
          structuredContent: { ok: true, text: args.text, count: args.count ?? null },
          isError: false,
        }
      },
    },
  ]
}

async function connectInMemory(t, server) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'in-memory-test', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  t.after(async () => {
    try { await client.close() } catch { /* ignore */ }
    try { await server.close() } catch { /* ignore */ }
  })
  return client
}

test('createMcpServer advertises only tools and reports serverInfo', async (t) => {
  const serverInfo = { name: 'custom-bili', version: '9.9.9' }
  const server = createMcpServer({ toolDefinitions: echoDefinitions(), serverInfo })
  const client = await connectInMemory(t, server)

  assert.deepEqual(client.getServerVersion(), serverInfo)
  const caps = client.getServerCapabilities()
  assert.equal(typeof caps?.tools, 'object')
  assert.equal(caps.resources, undefined)
  assert.equal(caps.prompts, undefined)
})

test('createMcpServer uses default serverInfo from package metadata', async (t) => {
  const server = createMcpServer({ toolDefinitions: echoDefinitions() })
  const client = await connectInMemory(t, server)

  assert.equal(client.getServerVersion()?.name, 'awesome-bilibili-bot')
  assert.equal(client.getServerVersion()?.version, pkg.version)
})

test('listTools exposes the exact definition names, descriptions, and input schemas', async (t) => {
  const definitions = [
    ...echoDefinitions(),
    {
      name: 'second_tool',
      description: 'Second tool',
      inputSchema: {
        type: 'object',
        properties: { flag: { type: 'boolean' } },
        additionalProperties: false,
      },
      async handler() {
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true }, isError: false }
      },
    },
  ]
  const server = createMcpServer({ toolDefinitions: definitions })
  const client = await connectInMemory(t, server)

  const list = await client.listTools()
  assert.deepEqual(list.tools.map((tool) => tool.name), ['echo', 'second_tool'])
  assert.deepEqual(list.tools[0].inputSchema, definitions[0].inputSchema)
  assert.equal(list.tools[0].description, definitions[0].description)
  assert.deepEqual(list.tools[1].inputSchema, definitions[1].inputSchema)
  assert.equal(list.tools[1].description, definitions[1].description)
})

test('tools/call forwards arguments and returns structuredContent', async (t) => {
  const calls = []
  const server = createMcpServer({
    toolDefinitions: echoDefinitions(calls),
    context: { principal: 'host-owner', force: true },
  })
  const client = await connectInMemory(t, server)

  const result = await client.callTool({ name: 'echo', arguments: { text: 'hello', count: 2 } })
  assert.equal(result.isError, false)
  assert.deepEqual(result.structuredContent, { ok: true, text: 'hello', count: 2 })
  assert.equal(result.content[0].type, 'text')
  assert.equal(result.content[0].text, 'echo:hello')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, { text: 'hello', count: 2 })
  assert.equal(calls[0].context.principal, 'host-owner')
  assert.equal(calls[0].context.force, true)
})

test('handler context is trusted server-side and never derived from tool arguments', async (t) => {
  const definition = {
    name: 'inspect',
    description: 'Report trusted context and argument',
    inputSchema: {
      type: 'object',
      properties: { principal: { type: 'string' } },
      additionalProperties: false,
    },
    async handler(args, context) {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          ok: true,
          contextPrincipal: context.principal ?? null,
          argPrincipal: args.principal ?? null,
        },
        isError: false,
      }
    },
  }
  const server = createMcpServer({
    toolDefinitions: [definition],
    context: { principal: 'trusted-host' },
  })
  const client = await connectInMemory(t, server)

  const result = await client.callTool({ name: 'inspect', arguments: { principal: 'attacker' } })
  assert.equal(result.isError, false)
  assert.equal(result.structuredContent.contextPrincipal, 'trusted-host')
  assert.equal(result.structuredContent.argPrincipal, 'attacker')
})

test('context factory receives server-side request metadata', async (t) => {
  const seen = []
  const server = createMcpServer({
    toolDefinitions: echoDefinitions(),
    context(input) {
      seen.push(input)
      return { principal: 'factory-owner', tool: input?.request?.params?.name }
    },
  })
  const client = await connectInMemory(t, server)

  const result = await client.callTool({ name: 'echo', arguments: { text: 'x' } })
  assert.equal(result.isError, false)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].request.params.name, 'echo')
  assert.equal(typeof seen[0].extra, 'object')
})

test('structured errors and isError flag pass through unchanged', async (t) => {
  const structured = {
    ok: false,
    error: { code: 'blocked', message: 'commenting is disabled' },
    blocked: true,
  }
  const definition = {
    name: 'fails',
    description: 'Return structured failure',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {
      return {
        content: [{ type: 'text', text: JSON.stringify(structured) }],
        structuredContent: structured,
        isError: true,
      }
    },
  }
  const server = createMcpServer({ toolDefinitions: [definition] })
  const client = await connectInMemory(t, server)

  const result = await client.callTool({ name: 'fails', arguments: {} })
  assert.equal(result.isError, true)
  assert.deepEqual(result.structuredContent, structured)
  assert.equal(result.content[0].type, 'text')
})

test('image content blocks pass through alongside text and structured content', async (t) => {
  const image = { type: 'image', data: 'QUJDRA==', mimeType: 'image/png' }
  const definition = {
    name: 'picture',
    description: 'Return an image',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {
      return {
        content: [{ type: 'text', text: '{"ok":true}' }, image],
        structuredContent: { ok: true, images_available: true, image_count: 1 },
        isError: false,
      }
    },
  }
  const server = createMcpServer({ toolDefinitions: [definition] })
  const client = await connectInMemory(t, server)

  const result = await client.callTool({ name: 'picture', arguments: {} })
  assert.equal(result.isError, false)
  assert.deepEqual(result.content[1], image)
  assert.equal(result.structuredContent.images_available, true)
})

test('invalid schema arguments fail clearly without invoking the handler', async (t) => {
  const calls = []
  const server = createMcpServer({ toolDefinitions: echoDefinitions(calls) })
  const client = await connectInMemory(t, server)

  for (const badArgs of [
    {},
    { text: 'ok', unknownField: true },
    { text: 123 },
    { text: 'ok', count: '2' },
    { text: 'ok', count: 99 },
  ]) {
    const result = await client.callTool({ name: 'echo', arguments: badArgs })
    assert.equal(result.isError, true, `expected error for ${JSON.stringify(badArgs)}`)
    assert.equal(result.structuredContent?.ok, false)
    assert.equal(result.structuredContent?.error?.code, 'invalid_input')
    assert.equal(typeof result.structuredContent?.error?.message, 'string')
  }
  assert.equal(calls.length, 0)
})

test('unknown tool names are rejected as an MCP error', async (t) => {
  const server = createMcpServer({ toolDefinitions: echoDefinitions() })
  const client = await connectInMemory(t, server)

  await assert.rejects(
    () => client.callTool({ name: 'does_not_exist', arguments: {} }),
    /does_not_exist|not found|unknown/i,
  )
})

test('createMcpServer validates tool definitions and rejects duplicates', () => {
  assert.throws(() => createMcpServer(), /toolDefinitions/i)
  assert.throws(() => createMcpServer({ toolDefinitions: 'nope' }), /toolDefinitions/i)
  const valid = {
    name: 'dup',
    description: 'Duplicate',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {},
  }
  assert.throws(
    () => createMcpServer({ toolDefinitions: [valid, { ...valid }] }),
    /duplicate/i,
  )
})

test('integration: real Task 3 definitions mount cleanly and image results pass through', async (t) => {
  const definitions = createToolDefinitions({
    bilibiliCore: {
      async call(name) {
        if (name === 'bili_check_credential') return { logged_in: true, uid: '42', username: 'tester' }
        return { ok: true }
      },
    },
    historyService: {
      async getCover({ bvid }) {
        return {
          ok: true,
          bvid,
          title: 'Cover video',
          image: { data: 'QUJD', mimeType: 'image/jpeg' },
        }
      },
    },
  })
  const server = createMcpServer({ toolDefinitions: definitions })
  const client = await connectInMemory(t, server)

  const list = await client.listTools()
  const names = list.tools.map((tool) => tool.name)
  for (const required of REQUIRED_TOOL_NAMES) assert.ok(names.includes(required), `missing ${required}`)
  assert.equal(names.length, definitions.length)

  const whoami = await client.callTool({ name: 'bili_whoami', arguments: {} })
  assert.equal(whoami.isError, false)
  assert.equal(whoami.structuredContent.loggedIn, true)
  assert.equal(whoami.structuredContent.username, 'tester')

  const cover = await client.callTool({ name: 'bili_cover', arguments: { bvid: BV } })
  assert.equal(cover.isError, false)
  assert.deepEqual(cover.content[1], { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' })
  assert.equal(cover.structuredContent.images_available, true)
})

test('HTTP handler rejects missing/invalid bearer before parsing body or building the server', async (t) => {
  const calls = []
  let serverBuilds = 0
  const logs = []
  const logger = {
    info: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  }
  const started = await startMcpHttpServer({
    serverFactory() {
      serverBuilds++
      return createMcpServer({
        toolDefinitions: echoDefinitions(calls),
        context: { principal: 'host-owner' },
      })
    },
    token: TOKEN,
    host: DEFAULT_MCP_HOST,
    port: 0,
    logger,
  })
  t.after(() => started.close())

  const validBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: 'hi' } },
  })

  const missing = await fetch(started.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not valid json',
  })
  assert.equal(missing.status, 401)
  assert.match(missing.headers.get('www-authenticate') ?? '', /bearer/i)
  assert.equal((await missing.text()).includes(TOKEN), false)

  const wrong = await fetch(started.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${'b'.repeat(64)}` },
    body: validBody,
  })
  assert.equal(wrong.status, 403)
  assert.equal((await wrong.text()).includes(TOKEN), false)

  const malformedHeader = await fetch(started.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Basic abc' },
    body: validBody,
  })
  assert.equal(malformedHeader.status, 403)

  assert.equal(serverBuilds, 0)
  assert.equal(calls.length, 0)
  assert.equal(JSON.stringify(logs).includes(TOKEN), false)
  assert.equal(logs.some((line) => line.includes(TOKEN)), false)

  // With a valid token the transport parses the body (and reports a parse error), proving auth ran first.
  const malformedBody = await fetch(started.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${TOKEN}`,
    },
    body: '{not valid json',
  })
  assert.equal(malformedBody.status, 400)
  assert.equal(serverBuilds, 1)
  assert.equal(calls.length, 0)
  assert.equal(JSON.stringify(logs).includes(TOKEN), false)
})

test('Streamable HTTP MCP client works with a valid bearer token', async (t) => {
  const calls = []
  const logs = []
  const logger = {
    info: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  }
  const server = createMcpServer({
    toolDefinitions: echoDefinitions(calls),
    serverInfo: { name: 'http-bili', version: '1.2.3' },
    context: { principal: 'host-owner' },
  })
  const started = await startMcpHttpServer({
    server,
    token: TOKEN,
    host: DEFAULT_MCP_HOST,
    port: 0,
    path: DEFAULT_MCP_PATH,
    logger,
  })

  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
  })
  const client = new Client({ name: 'http-test', version: '0.0.0' })
  try {
    await client.connect(transport)
    assert.equal(client.getServerVersion()?.name, 'http-bili')
    const list = await client.listTools()
    assert.deepEqual(list.tools.map((tool) => tool.name), ['echo'])
    const result = await client.callTool({ name: 'echo', arguments: { text: 'over-http' } })
    assert.equal(result.isError, false)
    assert.deepEqual(result.structuredContent, { ok: true, text: 'over-http', count: null })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].context.principal, 'host-owner')
    assert.equal(JSON.stringify(logs).includes(TOKEN), false)
  } finally {
    try { await client.close() } catch { /* ignore */ }
    await started.close()
  }
})

test('multiple Streamable HTTP clients can connect concurrently', async (t) => {
  const calls = []
  const started = await startMcpHttpServer({
    server: createMcpServer({ toolDefinitions: echoDefinitions(calls) }),
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
  })
  t.after(() => started.close())

  const makeClient = () => new Client({ name: 'concurrent', version: '0.0.0' })
  const makeTransport = () => new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
  })
  const clientA = makeClient()
  const clientB = makeClient()
  try {
    await Promise.all([clientA.connect(makeTransport()), clientB.connect(makeTransport())])
    const results = await Promise.all([
      clientA.callTool({ name: 'echo', arguments: { text: 'a' } }),
      clientB.callTool({ name: 'echo', arguments: { text: 'b' } }),
    ])
    assert.equal(results[0].structuredContent.text, 'a')
    assert.equal(results[1].structuredContent.text, 'b')
    assert.equal(calls.length, 2)
  } finally {
    await Promise.allSettled([clientA.close(), clientB.close()])
  }
})

test('HTTP handler enforces path and method after authentication; GET returns 405 for SSE', async (t) => {
  const started = await startMcpHttpServer({
    server: createMcpServer({ toolDefinitions: echoDefinitions() }),
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
    path: '/custom-mcp',
  })
  t.after(() => started.close())

  const wrongPath = await fetch(started.url.replace('/custom-mcp', '/other'), {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(wrongPath.status, 404)

  const getResponse = await fetch(started.url, {
    method: 'GET',
    headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
  })
  assert.equal(getResponse.status, 405)
})

test('HTTP server helpers validate token and loopback host', async () => {
  const server = createMcpServer({ toolDefinitions: echoDefinitions() })
  assert.throws(() => createMcpHttpHandler({ server, token: '' }), /token/i)
  assert.throws(() => createMcpHttpHandler({ server, token: 'a'.repeat(16), path: 'no-slash' }), /path/i)
  assert.equal(DEFAULT_MCP_PORT > 0, true)
  await assert.rejects(
    () => startMcpHttpServer({ server, token: TOKEN, host: '0.0.0.0', port: 0 }),
    /loopback/i,
  )
})

test('HTTP server allows a non-loopback bind only when explicitly opted in', async () => {
  const server = createMcpServer({ toolDefinitions: echoDefinitions() })
  const started = await startMcpHttpServer({
    server, token: TOKEN, host: '0.0.0.0', port: 0, allowNonLoopback: true,
  })
  try {
    assert.equal(started.host, '0.0.0.0')
    assert.ok(started.port > 0)
    assert.match(started.url, /^http:\/\/0\.0\.0\.0:\d+\/mcp$/)
  } finally {
    await started.close()
  }
  await assert.rejects(
    () => startMcpHttpServer({ server, token: TOKEN, host: 'not-an-ip', port: 0, allowNonLoopback: true }),
    /IP address/i,
  )
})
