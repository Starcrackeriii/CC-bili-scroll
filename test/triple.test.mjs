import assert from 'node:assert/strict'
import test from 'node:test'
import { createToolDefinitions } from '../lib/mcp-tool-definitions.mjs'

const BV = 'BV1aaaaaaaaa'

test('bili_triple calls core with validated bvid and wraps results/errors', async () => {
  const calls = []
  const defs = createToolDefinitions({
    bilibiliCore: {
      async call(name, args) {
        calls.push({ name, args })
        if (args.bvid === 'BV1bbbbbbbbb') return { ok: false, error: '需要登录' }
        return { ok: true, result: { like: true, coin: true, fav: true } }
      },
    },
  })
  const triple = defs.find((d) => d.name === 'bili_triple')
  assert.ok(triple)

  const ok = await triple.handler({ bvid: BV }, {})
  assert.equal(ok.isError, false)
  assert.equal(ok.structuredContent.ok, true)
  assert.equal(ok.structuredContent.bvid, BV)
  assert.deepEqual(calls.at(-1), { name: 'bili_triple', args: { bvid: BV } })

  const bad = await triple.handler({ bvid: 'not-a-bvid' }, {})
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'invalid_input')

  const extra = await triple.handler({ bvid: BV, force: true }, {})
  assert.equal(extra.isError, true)
  assert.equal(extra.structuredContent.error.code, 'invalid_input')

  const failed = await triple.handler({ bvid: 'BV1bbbbbbbbb' }, {})
  assert.equal(failed.isError, true)
  assert.equal(failed.structuredContent.error.code, 'triple_failed')
})

test('bili_tool_router exposes bili_triple in actions group', async () => {
  const defs = createToolDefinitions({ bilibiliCore: { async call() { return { ok: true } } } })
  const router = defs.find((d) => d.name === 'bili_tool_router')
  const listed = await router.handler({ action: 'list_tools', group: 'actions' }, {})
  assert.equal(listed.isError, false)
  assert.ok(listed.structuredContent.tools.some((tool) => tool.name === 'bili_triple'))
})
