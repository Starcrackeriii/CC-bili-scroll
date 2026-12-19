// node --test test/bilibili-core.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBilibiliCore } from '../lib/bilibili-core.mjs'

function fakeClient(overrides = {}) {
  const calls = []
  const rawCalls = []
  const client = {
    startCalls: 0,
    stopCalls: 0,
    calls,
    rawCalls,
    async start() { client.startCalls++ },
    stop() { client.stopCalls++ },
    async call(name, args, options) {
      calls.push({ name, args, options })
      return { ok: true, name }
    },
    async callRaw(name, args, options) {
      rawCalls.push({ name, args, options })
      return { json: { ok: true }, images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] }
    },
    ...overrides,
  }
  return client
}

function coreWithFactory(t) {
  const client = fakeClient()
  let factoryCalls = 0
  let factoryOptions = null
  const core = createBilibiliCore({
    pythonCommand: 'python',
    serverScript: '/tmp/mcp_server.py',
    cwd: '/tmp/home',
    env: { PYTHONIOENCODING: 'utf-8' },
    log: () => {},
    clientFactory: (options) => {
      factoryCalls++
      factoryOptions = options
      return client
    },
  })
  t.after(() => core.stop())
  return {
    core,
    client,
    get factoryCalls() { return factoryCalls },
    get factoryOptions() { return factoryOptions },
  }
}

test('懒启动：首次 start 或 call 之前不创建也不启动客户端', async (t) => {
  const h = coreWithFactory(t)
  assert.equal(h.factoryCalls, 0)
  assert.equal(h.client.startCalls, 0)

  await h.core.start()
  assert.equal(h.factoryCalls, 1)
  assert.equal(h.client.startCalls, 1)

  await h.core.start()
  assert.equal(h.factoryCalls, 1)
  assert.equal(h.client.startCalls, 1)
})

test('并发 start 只启动一次客户端', async (t) => {
  const client = fakeClient()
  let release
  client.start = () => {
    client.startCalls++
    return new Promise((resolve) => { release = resolve })
  }
  const core = createBilibiliCore({ clientFactory: () => client })
  t.after(() => core.stop())

  const p1 = core.start()
  const p2 = core.start()
  await Promise.resolve()
  assert.equal(client.startCalls, 1)
  release()
  await Promise.all([p1, p2])
  assert.equal(client.startCalls, 1)
})

test('call 会懒启动，并原样转发工具名、参数和选项', async (t) => {
  const { core, client } = coreWithFactory(t)
  const args = { bvid: 'BV1xx411c7mD', nested: { a: [1, 2] } }
  const options = { timeoutMs: 1234 }
  const fakeReturn = { title: '测试' }
  client.call = async (name, a, o) => {
    client.calls.push({ name, args: a, options: o })
    return fakeReturn
  }

  const got = await core.call('bili_get_info', args, options)

  assert.equal(client.startCalls, 1)
  assert.equal(client.calls.length, 1)
  assert.equal(client.calls[0].name, 'bili_get_info')
  assert.equal(client.calls[0].args, args, '参数应原样转发（同一个对象）')
  assert.equal(client.calls[0].options, options, '选项应原样转发（同一个对象）')
  assert.equal(got, fakeReturn)
})

test('callRaw 原样保留图片块，并原样转发参数和选项', async (t) => {
  const { core, client } = coreWithFactory(t)
  const args = { bvid: 'BV1xx411c7mD', withCover: true }
  const options = { timeoutMs: 4567, signal: new AbortController().signal }
  const fakeReturn = {
    json: { bvid: 'BV1xx411c7mD' },
    images: [
      { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      { data: '/9j/4AAQ', mimeType: 'image/jpeg' },
    ],
  }
  client.callRaw = async (name, a, o) => {
    client.rawCalls.push({ name, args: a, options: o })
    return fakeReturn
  }

  const got = await core.callRaw('bili_get_info', args, options)

  assert.equal(client.startCalls, 1)
  assert.equal(client.rawCalls.length, 1)
  assert.equal(client.rawCalls[0].name, 'bili_get_info')
  assert.equal(client.rawCalls[0].args, args)
  assert.equal(client.rawCalls[0].options, options)
  assert.equal(got, fakeReturn)
  assert.deepEqual(got.images, fakeReturn.images)
})

test('stop 幂等：未启动时安全，重复调用只停止一次', async (t) => {
  const client = fakeClient()
  let factoryCalls = 0
  const core = createBilibiliCore({ clientFactory: () => { factoryCalls++; return client } })

  core.stop()
  assert.equal(factoryCalls, 0)
  assert.equal(client.stopCalls, 0)

  await core.call('bili_whoami', {})
  const before = client.stopCalls
  core.stop()
  core.stop()
  assert.equal(client.stopCalls, before + 1)
})

test('stop 之后再次 start 会重新创建并启动客户端', async (t) => {
  const clients = []
  const core = createBilibiliCore({ clientFactory: () => { const c = fakeClient(); clients.push(c); return c } })
  t.after(() => core.stop())

  await core.start()
  assert.equal(clients.length, 1)
  core.stop()
  await core.start()
  assert.equal(clients.length, 2)
  assert.equal(clients[0].stopCalls, 1)
  assert.equal(clients[1].startCalls, 1)
})

test('排队中的 start 被 stop 取消：不会偷偷启动子进程', async (t) => {
  const client = fakeClient()
  client.running = false
  client.start = async () => { client.startCalls++; client.running = true }
  client.stop = () => { client.stopCalls++; client.running = false }
  let factoryCalls = 0
  const core = createBilibiliCore({ clientFactory: () => { factoryCalls++; return client } })

  const pending = core.call('bili_whoami', {})
  core.stop()
  await assert.rejects(pending, /已停止/)
  assert.equal(factoryCalls, 1)
  assert.equal(client.stopCalls, 1)
  assert.equal(client.startCalls, 0)
  assert.equal(client.running, false)
})

test('同步 start-stop-start 只会启动最后一个客户端，前一个不残留子进程', async (t) => {
  const clients = []
  const core = createBilibiliCore({ clientFactory: () => { const c = fakeClient(); clients.push(c); return c } })
  t.after(() => core.stop())

  const p1 = core.start()
  core.stop()
  const p2 = core.start()
  await Promise.all([p1, p2])

  assert.equal(clients.length, 2)
  assert.equal(clients[0].startCalls, 0)
  assert.equal(clients[0].stopCalls, 1)
  assert.equal(clients[1].startCalls, 1)
})

test('call / callRaw 的错误原样抛出，不返回假成功', async (t) => {
  const client = fakeClient()
  const boom = new Error('MCP 工具 bili_get_info 报错')
  client.call = async () => { throw boom }
  client.callRaw = async () => { throw boom }
  const core = createBilibiliCore({ clientFactory: () => client })
  t.after(() => core.stop())

  await assert.rejects(core.call('bili_get_info', {}), (err) => err === boom)
  await assert.rejects(core.callRaw('bili_get_info', {}), (err) => err === boom)
})

test('启动失败会抛出，且下次调用可重新尝试', async (t) => {
  const boom = new Error('MCP 子进程启动失败')
  let attempts = 0
  const clients = []
  const core = createBilibiliCore({
    clientFactory: () => {
      attempts++
      const client = fakeClient({
        async start() {
          client.startCalls++
          if (attempts === 1) throw boom
        },
      })
      clients.push(client)
      return client
    },
  })
  t.after(() => core.stop())

  await assert.rejects(core.call('bili_whoami', {}), (err) => err === boom)
  assert.equal(clients[0].calls.length, 0, '启动失败时不应调用工具')
  await core.call('bili_whoami', { a: 1 })
  assert.equal(attempts, 2)
  assert.equal(clients[1].calls.length, 1)
})

function createCoreWithFakeServer(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-core-'))
  const script = join(dir, 'mcp_server.py')
  writeFileSync(script, `
let buf = ''
function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send(msg.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } })
    } else if (msg.method === 'tools/call') {
      if (msg.params.name === 'crash') process.exit(7)
      if (msg.params.name === 'echo') {
        send(msg.id, { content: [{ type: 'text', text: JSON.stringify(msg.params.arguments) }] })
      } else if (msg.params.name === 'picture') {
        send(msg.id, { content: [
          { type: 'text', text: JSON.stringify({ ok: true }) },
          { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
        ] })
      }
    }
  }
})
`, 'utf8')
  const core = createBilibiliCore({
    pythonCommand: process.execPath,
    serverScript: script,
    cwd: dir,
    ...overrides,
  })
  // 单一清理钩子：必须先停子进程，再删临时目录。
  // Windows 上删正在用的 cwd 会 EBUSY/EPERM，kill 也是异步生效，所以带重试。
  t.after(async () => {
    core.stop()
    await new Promise((resolve) => setTimeout(resolve, 50))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return core
}

test('默认 McpClient：参数往返与原样保留图片块', async (t) => {
  const core = createCoreWithFakeServer(t, { env: { BILI_DUTY_TEST: '1' } })

  const args = { bvid: 'BV1xx411c7mD', n: 2 }
  const echoed = await core.call('echo', args)
  assert.deepEqual(echoed, args)

  const raw = await core.callRaw('picture', { bvid: 'BV1xx411c7mD' })
  assert.deepEqual(raw.json, { ok: true })
  assert.deepEqual(raw.images, [{ data: 'aGVsbG8=', mimeType: 'image/png' }])
})

test('默认 McpClient：子进程退出会拒绝挂起的调用，不返回假成功', async (t) => {
  const core = createCoreWithFakeServer(t)

  await assert.rejects(
    core.call('crash', {}),
    (err) => /code=7/.test(String(err?.message ?? err)),
  )
})
