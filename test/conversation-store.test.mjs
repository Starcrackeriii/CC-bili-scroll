import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createConversationStore, ownerSessionKey } from '../lib/conversation-store.mjs'

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'conversation-store-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function conversationFile(home, key) {
  return join(home, 'memory', 'conversations', `${key}.json`)
}

test('ownerSessionKey hashes normalized owner UID without exposing raw UID', () => {
  const key = ownerSessionKey(123456789)
  assert.match(key, /^[a-f0-9]{64}$/)
  assert.equal(key, ownerSessionKey(123456789))
  assert.equal(key, ownerSessionKey('123456789'))
  assert.notEqual(key, ownerSessionKey(987654321))
  assert.equal(key.includes('123456789'), false)

  for (const bad of [0, -1, 1.5, NaN, Infinity, '', 'abc', '../123', '123abc', Number.MAX_SAFE_INTEGER + 1, null, undefined]) {
    assert.throws(() => ownerSessionKey(bad), TypeError, `expected ${String(bad)} to be rejected`)
  }
})

test('appendTurn stores ordered user/assistant turns and reloads from disk', (t) => {
  const home = tempHome(t)
  const clock = () => new Date('2026-11-07T10:00:00.000Z')
  const store = createConversationStore({ appHome: home, clock })
  const key = ownerSessionKey(123456789)
  const file = conversationFile(home, key)

  assert.deepEqual(store.get(key), { messages: [], updatedAt: null })
  assert.equal(existsSync(join(home, 'memory', 'conversations')), true)

  const first = store.appendTurn(key, 'hello', 'hi there')
  assert.deepEqual(first.messages, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' },
  ])
  assert.equal(first.updatedAt, '2026-11-07T10:00:00.000Z')
  assert.equal(existsSync(file), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).messages.length, 2)

  const second = store.appendTurn(key, 'second question', 'second answer')
  assert.deepEqual(second.messages, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' },
    { role: 'user', content: 'second question' },
    { role: 'assistant', content: 'second answer' },
  ])

  const reloaded = createConversationStore({ appHome: home, clock })
  assert.deepEqual(reloaded.get(key), second)

  // Returned objects are defensive copies: mutating them does not change storage.
  second.messages[0].content = 'mutated'
  assert.equal(reloaded.get(key).messages[0].content, 'hello')
})

test('conversations are isolated per owner and filenames never contain the raw UID', (t) => {
  const home = tempHome(t)
  const store = createConversationStore({ appHome: home })
  const ownerA = 123456789
  const ownerB = 987654321
  const keyA = ownerSessionKey(ownerA)
  const keyB = ownerSessionKey(ownerB)

  store.appendTurn(keyA, 'from A', 'reply A')
  assert.deepEqual(store.get(keyB), { messages: [], updatedAt: null })

  store.appendTurn(keyB, 'from B', 'reply B')
  assert.deepEqual(store.get(keyA).messages, [
    { role: 'user', content: 'from A' },
    { role: 'assistant', content: 'reply A' },
  ])
  assert.deepEqual(store.get(keyB).messages, [
    { role: 'user', content: 'from B' },
    { role: 'assistant', content: 'reply B' },
  ])

  const names = readdirSync(join(home, 'memory', 'conversations')).sort()
  assert.deepEqual(names, [`${keyA}.json`, `${keyB}.json`].sort())
  for (const name of names) {
    assert.match(name, /^[a-f0-9]{64}\.json$/)
    assert.equal(name.includes(String(ownerA)), false)
    assert.equal(name.includes(String(ownerB)), false)
  }
})

test('conversation keeps only the newest maxMessages messages and trims oldest first', (t) => {
  const home = tempHome(t)
  const store = createConversationStore({ appHome: home, maxMessages: 20 })
  const key = ownerSessionKey(42)

  for (let i = 0; i < 15; i++) store.appendTurn(key, `u-${i}`, `a-${i}`)
  const convo = store.get(key)
  assert.equal(convo.messages.length, 20)
  assert.deepEqual(convo.messages[0], { role: 'user', content: 'u-5' })
  assert.deepEqual(convo.messages[1], { role: 'assistant', content: 'a-5' })
  assert.deepEqual(convo.messages[18], { role: 'user', content: 'u-14' })
  assert.deepEqual(convo.messages[19], { role: 'assistant', content: 'a-14' })

  const smallHome = tempHome(t)
  const small = createConversationStore({ appHome: smallHome, maxMessages: 4 })
  for (let i = 0; i < 3; i++) small.appendTurn(key, `u-${i}`, `a-${i}`)
  assert.deepEqual(small.get(key).messages, [
    { role: 'user', content: 'u-1' },
    { role: 'assistant', content: 'a-1' },
    { role: 'user', content: 'u-2' },
    { role: 'assistant', content: 'a-2' },
  ])
})

test('clear removes only the selected conversation and reports whether it existed', (t) => {
  const home = tempHome(t)
  const store = createConversationStore({ appHome: home })
  const keyA = ownerSessionKey(111)
  const keyB = ownerSessionKey(222)

  store.appendTurn(keyA, 'A1', 'A2')
  store.appendTurn(keyB, 'B1', 'B2')

  assert.equal(store.clear(keyA), true)
  assert.equal(store.clear(keyA), false)
  assert.deepEqual(store.get(keyA), { messages: [], updatedAt: null })
  assert.deepEqual(store.get(keyB).messages, [
    { role: 'user', content: 'B1' },
    { role: 'assistant', content: 'B2' },
  ])
  assert.equal(existsSync(conversationFile(home, keyA)), false)
  assert.equal(existsSync(conversationFile(home, keyB)), true)
  assert.equal(store.clear(ownerSessionKey(333)), false)
})

test('corrupt records are treated as empty and recovered predictably', (t) => {
  const home = tempHome(t)
  const store = createConversationStore({ appHome: home })
  const key = ownerSessionKey(555)
  const file = conversationFile(home, key)
  mkdirSync(join(home, 'memory', 'conversations'), { recursive: true })

  writeFileSync(file, '{not valid json', 'utf8')
  assert.deepEqual(store.get(key), { messages: [], updatedAt: null })
  const recovered = store.appendTurn(key, 'after corruption', 'recovered')
  assert.deepEqual(recovered.messages, [
    { role: 'user', content: 'after corruption' },
    { role: 'assistant', content: 'recovered' },
  ])
  assert.equal(store.get(key).messages.length, 2)

  writeFileSync(file, JSON.stringify({ messages: [{ role: 'system', content: 'bad' }], updatedAt: 'nope' }), 'utf8')
  assert.deepEqual(store.get(key), { messages: [], updatedAt: null })
  assert.equal(store.clear(key), true)
  assert.equal(existsSync(file), false)
})

test('invalid session keys and symlink escapes are rejected', (t) => {
  const home = tempHome(t)
  const store = createConversationStore({ appHome: home })
  const key = ownerSessionKey(777)

  for (const bad of ['../escape', '123456789', '', 'A'.repeat(64), `${key}/../x`, `${key}.json`]) {
    assert.throws(() => store.get(bad), TypeError, `get should reject ${bad}`)
    assert.throws(() => store.appendTurn(bad, 'u', 'a'), TypeError, `appendTurn should reject ${bad}`)
    assert.throws(() => store.clear(bad), TypeError, `clear should reject ${bad}`)
  }
  assert.equal(existsSync(join(home, 'memory', 'conversations')), true)
  assert.deepEqual(readdirSync(join(home, 'memory', 'conversations')), [])

  const outside = tempHome(t)
  const outsideFile = join(outside, 'outside.json')
  writeFileSync(outsideFile, JSON.stringify({ version: 1, messages: [], updatedAt: '2026-11-07T10:00:00.000Z' }), 'utf8')
  mkdirSync(join(home, 'memory', 'conversations'), { recursive: true })
  symlinkSync(outsideFile, conversationFile(home, key))
  assert.throws(() => store.get(key), /escapes/)
  assert.throws(() => store.appendTurn(key, 'u', 'a'), /escapes/)
  assert.equal(readFileSync(outsideFile, 'utf8').includes('"u"'), false)

  const linkedHome = tempHome(t)
  const target = tempHome(t)
  mkdirSync(join(linkedHome, 'memory'), { recursive: true })
  symlinkSync(target, join(linkedHome, 'memory', 'conversations'))
  assert.throws(() => createConversationStore({ appHome: linkedHome }), /escapes/)
})

test('store validates inputs and writes atomically without leaving temp files', (t) => {
  const home = tempHome(t)
  assert.throws(() => createConversationStore({ appHome: '' }), TypeError)
  assert.throws(() => createConversationStore({ appHome: home, maxMessages: 0 }), TypeError)
  assert.throws(() => createConversationStore({ appHome: home, maxMessages: 1.5 }), TypeError)
  assert.throws(() => createConversationStore({ appHome: home, maxMessages: '20' }), TypeError)

  const store = createConversationStore({ appHome: home })
  const key = ownerSessionKey(888)
  assert.throws(() => store.appendTurn(key, '', 'assistant'), TypeError)
  assert.throws(() => store.appendTurn(key, 'user', '   '), TypeError)
  assert.throws(() => store.appendTurn(key, 'user', null), TypeError)

  store.appendTurn(key, 'first', 'reply')
  const names = readdirSync(join(home, 'memory', 'conversations'))
  assert.deepEqual(names, [`${key}.json`])
  assert.doesNotThrow(() => JSON.parse(readFileSync(conversationFile(home, key), 'utf8')))
})
