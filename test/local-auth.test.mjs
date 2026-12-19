// node --test test/local-auth.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  constantTimeEqual,
  isAuthorizedRequest,
  loadOrCreateLocalToken,
  verifyBearerToken,
} from '../lib/local-auth.mjs'

const POSIX = process.platform !== 'win32'
const HEX64 = /^[0-9a-f]{64}$/

function makeHome(t, prefix = 'bili-auth-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const tokenPathOf = (home) => join(home, 'secrets', 'local-token')
const secretsDirOf = (home) => join(home, 'secrets')

test('generates a random token and persists it with 0700 dir / 0600 file on POSIX', (t) => {
  const home = makeHome(t)
  const token = loadOrCreateLocalToken({ appHome: home })

  assert.equal(typeof token, 'string')
  assert.match(token, HEX64)
  assert.equal(existsSync(tokenPathOf(home)), true)
  assert.equal(readFileSync(tokenPathOf(home), 'utf8').trim(), token)

  if (POSIX) {
    assert.equal(statSync(secretsDirOf(home)).mode & 0o777, 0o700)
    assert.equal(statSync(tokenPathOf(home)).mode & 0o777, 0o600)
  }
})

test('reuses the persisted token on restart without calling the random source', (t) => {
  const home = makeHome(t)
  const bytes = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')
  let calls = 0
  const first = loadOrCreateLocalToken({
    appHome: home,
    randomBytes: (size) => {
      calls++
      assert.equal(size, 32)
      return bytes
    },
  })
  assert.equal(calls, 1)
  assert.equal(first, bytes.toString('hex'))
  const fileBefore = readFileSync(tokenPathOf(home), 'utf8')

  const second = loadOrCreateLocalToken({
    appHome: home,
    randomBytes: () => {
      throw new Error('should not generate a new token')
    },
  })
  assert.equal(second, first)
  assert.equal(readFileSync(tokenPathOf(home), 'utf8'), fileBefore)
})

test('creates missing appHome/secrets directories and supports custom randomBytes', (t) => {
  const base = makeHome(t)
  const home = join(base, 'nested', 'app-home')
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => i)
  const token = loadOrCreateLocalToken({
    appHome: home,
    randomBytes: () => bytes,
  })
  assert.equal(token, Buffer.from(bytes).toString('hex'))
  assert.equal(readFileSync(tokenPathOf(home), 'utf8').trim(), token)
})

test('rejects a random source that returns too few bytes', (t) => {
  const home = makeHome(t)
  assert.throws(
    () => loadOrCreateLocalToken({ appHome: home, randomBytes: () => Buffer.alloc(8, 1) }),
    /random source|entropy|token/i,
  )
  assert.equal(existsSync(tokenPathOf(home)), false)
})

test('hardens loose permissions on an existing token file and secrets dir (POSIX)', { skip: !POSIX }, (t) => {
  const home = makeHome(t)
  const dir = secretsDirOf(home)
  const file = tokenPathOf(home)
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  chmodSync(dir, 0o755)
  const stored = 'a'.repeat(64)
  writeFileSync(file, stored + '\n', { mode: 0o644 })
  chmodSync(file, 0o644)

  const token = loadOrCreateLocalToken({ appHome: home })
  assert.equal(token, stored)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('regenerates and replaces an invalid persisted token', (t) => {
  const home = makeHome(t)
  mkdirSync(secretsDirOf(home), { recursive: true })
  for (const garbage of ['', '   \n', 'short', 'has space in token', 'line1\nline2']) {
    writeFileSync(tokenPathOf(home), garbage, 'utf8')
    const token = loadOrCreateLocalToken({ appHome: home })
    assert.match(token, HEX64)
    assert.equal(readFileSync(tokenPathOf(home), 'utf8').trim(), token)
  }
})

test('rejects invalid appHome values', () => {
  assert.throws(() => loadOrCreateLocalToken({}), TypeError)
  assert.throws(() => loadOrCreateLocalToken({ appHome: '' }), TypeError)
  assert.throws(() => loadOrCreateLocalToken({ appHome: 123 }), TypeError)
  assert.throws(() => loadOrCreateLocalToken({ appHome: '/tmp/x\0y' }), TypeError)
})

test('rejects symlinks escaping appHome for the secrets dir or token file (POSIX)', { skip: !POSIX }, (t) => {
  const outside = makeHome(t, 'bili-auth-outside-')

  const home1 = makeHome(t)
  symlinkSync(outside, secretsDirOf(home1))
  assert.throws(() => loadOrCreateLocalToken({ appHome: home1 }), /path escapes appHome/)
  assert.equal(existsSync(join(outside, 'local-token')), false)

  const home2 = makeHome(t)
  mkdirSync(secretsDirOf(home2), { recursive: true })
  const outsideFile = join(outside, 'victim')
  writeFileSync(outsideFile, 'b'.repeat(64), 'utf8')
  symlinkSync(outsideFile, tokenPathOf(home2))
  assert.throws(() => loadOrCreateLocalToken({ appHome: home2 }), /path escapes appHome/)
  assert.equal(readFileSync(outsideFile, 'utf8'), 'b'.repeat(64))
})

test('redacts fs errors so the token never appears in thrown errors', (t) => {
  const home = makeHome(t)
  const known = 'c'.repeat(64)
  mkdirSync(secretsDirOf(home), { recursive: true })
  writeFileSync(tokenPathOf(home), known + '\n', 'utf8')

  assert.throws(
    () => loadOrCreateLocalToken({
      appHome: home,
      fsImpl: {
        readFileSync: () => {
          const err = new Error(`EIO while reading ${known}`)
          err.code = known
          throw err
        },
      },
    }),
    (err) => {
      assert.equal(String(err).includes(known), false)
      assert.equal(err.message.includes(known), false)
      assert.equal(err.code, undefined)
      assert.equal(err.cause, undefined)
      return true
    },
  )

  const home2 = makeHome(t)
  const generated = 'd'.repeat(64)
  const bytes = Buffer.from(generated, 'hex')
  assert.throws(
    () => loadOrCreateLocalToken({
      appHome: home2,
      randomBytes: () => bytes,
      fsImpl: {
        writeFileSync: () => {
          throw new Error(`ENOSPC writing ${generated}`)
        },
      },
    }),
    (err) => {
      assert.equal(String(err).includes(generated), false)
      assert.equal(err.message.includes(generated), false)
      assert.equal(err.cause, undefined)
      return true
    },
  )
})

test('never logs the token', (t) => {
  const home = makeHome(t)
  const calls = []
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error }
  console.log = (...args) => calls.push(args)
  console.info = (...args) => calls.push(args)
  console.warn = (...args) => calls.push(args)
  console.error = (...args) => calls.push(args)
  let token
  try {
    token = loadOrCreateLocalToken({ appHome: home })
  } finally {
    Object.assign(console, orig)
  }
  assert.match(token, HEX64)
  assert.deepEqual(calls, [])
})

test('constantTimeEqual compares equal and differing strings correctly', () => {
  assert.equal(constantTimeEqual('abcdef', 'abcdef'), true)
  assert.equal(constantTimeEqual('abcdef', 'abcdeg'), false)
  assert.equal(constantTimeEqual('abcdef', 'abcde'), false)
  assert.equal(constantTimeEqual('', ''), true)
  assert.equal(constantTimeEqual('abc', ''), false)
  assert.equal(constantTimeEqual(null, 'abc'), false)
  assert.equal(constantTimeEqual('abc', undefined), false)
  assert.equal(constantTimeEqual(123, 123), false)
  assert.equal(constantTimeEqual('令牌', '令牌'), true)
  assert.equal(constantTimeEqual('令牌', '令排'), false)
})

test('verifyBearerToken accepts only a well-formed, matching Authorization header', () => {
  const token = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
  assert.equal(verifyBearerToken(`Bearer ${token}`, token), true)
  assert.equal(verifyBearerToken(`bearer ${token}`, token), true)
  assert.equal(verifyBearerToken(`  Bearer   ${token}  `, token), true)

  assert.equal(verifyBearerToken(undefined, token), false)
  assert.equal(verifyBearerToken(null, token), false)
  assert.equal(verifyBearerToken('', token), false)
  assert.equal(verifyBearerToken(token, token), false)
  assert.equal(verifyBearerToken(`Token ${token}`, token), false)
  assert.equal(verifyBearerToken(`Basic ${token}`, token), false)
  assert.equal(verifyBearerToken('Bearer', token), false)
  assert.equal(verifyBearerToken('Bearer ', token), false)
  assert.equal(verifyBearerToken(`Bearer ${token} extra`, token), false)
  assert.equal(verifyBearerToken(`Bearer ${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`, token), false)
  assert.equal(verifyBearerToken('Bearer short', token), false)
  assert.equal(verifyBearerToken(`Bearer ${token}`, ''), false)
  assert.equal(verifyBearerToken(`Bearer ${token}`, undefined), false)
  assert.equal(verifyBearerToken('Bearer ', ''), false)
})

test('isAuthorizedRequest reads Authorization from Node and Fetch-style headers', () => {
  const token = 'f'.repeat(64)
  const expected = token

  assert.equal(isAuthorizedRequest({ headers: { authorization: `Bearer ${token}` } }, expected), true)
  assert.equal(isAuthorizedRequest({ headers: { Authorization: `Bearer ${token}` } }, expected), true)
  assert.equal(isAuthorizedRequest({ headers: new Headers({ Authorization: `Bearer ${token}` }) }, expected), true)
  assert.equal(isAuthorizedRequest({ headers: { authorization: `Bearer ${token.slice(0, -1)}e` } }, expected), false)
  assert.equal(isAuthorizedRequest({ headers: {} }, expected), false)
  assert.equal(isAuthorizedRequest({}, expected), false)
  assert.equal(isAuthorizedRequest(null, expected), false)
  assert.equal(isAuthorizedRequest(undefined, expected), false)
  assert.equal(isAuthorizedRequest({ headers: { authorization: `Bearer ${token}` } }, ''), false)
})
