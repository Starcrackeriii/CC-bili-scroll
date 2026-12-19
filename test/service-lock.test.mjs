// node --test test/service-lock.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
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
import { dirname, join } from 'node:path'
import {
  STALE_LOCK_AGE_MS,
  acquireServiceLock,
  defaultIsPidAlive,
} from '../lib/service-lock.mjs'

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const lockPathOf = (home) => join(home, 'state', 'service.lock')

function writeLock(home, record) {
  const file = lockPathOf(home)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(record), 'utf8')
}

function readLock(home) {
  return JSON.parse(readFileSync(lockPathOf(home), 'utf8'))
}

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => resolve())
  })
}

test('acquire creates a lock record with PID and injected timestamp, release removes it', (t) => {
  const home = makeHome(t)
  const lock = acquireServiceLock({
    appHome: home,
    pid: 4242,
    now: () => NOW,
    isPidAlive: () => false,
  })

  assert.equal(lock.acquired, true)
  assert.equal(lock.owner.pid, 4242)
  assert.equal(lock.owner.startedAt, NOW)
  assert.equal(typeof lock.owner.token, 'string')
  assert.ok(lock.owner.token.length > 0)

  const stored = readLock(home)
  assert.equal(stored.pid, 4242)
  assert.equal(stored.startedAt, NOW)
  assert.equal(stored.token, lock.owner.token)

  if (process.platform !== 'win32') {
    assert.equal(statSync(lockPathOf(home)).mode & 0o777, 0o600)
  }

  assert.equal(lock.release(), true)
  assert.equal(existsSync(lockPathOf(home)), false)
  // release 幂等：第二次调用安静返回 false，不抛错
  assert.equal(lock.release(), false)
})

test('competing process is rejected while the holder PID is alive, and cannot release it', (t) => {
  const home = makeHome(t)
  const first = acquireServiceLock({
    appHome: home,
    pid: 1111,
    now: () => NOW,
    isPidAlive: () => true,
  })
  assert.equal(first.acquired, true)
  const before = readFileSync(lockPathOf(home), 'utf8')

  const probed = []
  const second = acquireServiceLock({
    appHome: home,
    pid: 2222,
    now: () => NOW + 5000,
    isPidAlive: (pid) => {
      probed.push(pid)
      return pid === 1111
    },
  })

  assert.equal(second.acquired, false)
  assert.deepEqual(probed, [1111])
  assert.equal(second.owner.pid, 1111)
  assert.equal(second.release(), false)
  assert.equal(readFileSync(lockPathOf(home), 'utf8'), before)
})

test('stale lock from a dead PID is recovered and replaced', (t) => {
  const home = makeHome(t)
  writeLock(home, { pid: 999999, startedAt: NOW - 1000, token: 'old-owner-token' })

  const probed = []
  const lock = acquireServiceLock({
    appHome: home,
    pid: 3333,
    now: () => NOW,
    isPidAlive: (pid) => {
      probed.push(pid)
      return false
    },
  })

  assert.equal(lock.acquired, true)
  assert.deepEqual(probed, [999999])
  assert.equal(lock.owner.pid, 3333)
  assert.equal(lock.owner.startedAt, NOW)
  const stored = readLock(home)
  assert.equal(stored.pid, 3333)
  assert.equal(stored.startedAt, NOW)
})

test('live PID is preserved even when its lock timestamp is old (long-lived daemon)', (t) => {
  const home = makeHome(t)
  const oldStartedAt = NOW - DAY * 10
  writeLock(home, { pid: 4444, startedAt: oldStartedAt, token: 'live-owner-token' })
  const before = readFileSync(lockPathOf(home), 'utf8')

  const lock = acquireServiceLock({
    appHome: home,
    pid: 5555,
    now: () => NOW,
    isPidAlive: () => true,
  })

  assert.equal(lock.acquired, false)
  assert.equal(lock.owner.pid, 4444)
  assert.equal(lock.owner.startedAt, oldStartedAt)
  assert.equal(readFileSync(lockPathOf(home), 'utf8'), before)
})

test('crash-aged lock is reclaimed when PID liveness cannot be confirmed', (t) => {
  const home = makeHome(t)
  const oldStartedAt = NOW - STALE_LOCK_AGE_MS - 60_000
  writeLock(home, { pid: 6666, startedAt: oldStartedAt, token: 'aged-owner-token' })

  const recovered = acquireServiceLock({
    appHome: home,
    pid: 7777,
    now: () => NOW,
    isPidAlive: () => undefined,
  })
  assert.equal(recovered.acquired, true)
  assert.equal(recovered.owner.pid, 7777)
  assert.equal(readLock(home).pid, 7777)

  // 同样无法确认存活、但时间戳很新：保守保留
  writeLock(home, { pid: 8888, startedAt: NOW - 1000, token: 'fresh-owner-token' })
  const preserved = acquireServiceLock({
    appHome: home,
    pid: 9999,
    now: () => NOW,
    isPidAlive: () => {
      throw new Error('probe unavailable')
    },
  })
  assert.equal(preserved.acquired, false)
  assert.equal(preserved.owner.pid, 8888)
})

test('corrupt lock files are replaced predictably', (t) => {
  const home = makeHome(t)
  const file = lockPathOf(home)
  mkdirSync(dirname(file), { recursive: true })

  for (const garbage of ['', 'not json {', 'null', '{"pid":"abc","startedAt":1}', '{"pid":7}']) {
    writeFileSync(file, garbage, 'utf8')
    const lock = acquireServiceLock({
      appHome: home,
      pid: 1212,
      now: () => NOW,
      isPidAlive: () => true,
    })
    assert.equal(lock.acquired, true, `should reclaim corrupt lock: ${JSON.stringify(garbage)}`)
    assert.equal(lock.owner.pid, 1212)
    const stored = readLock(home)
    assert.equal(stored.pid, 1212)
    assert.equal(stored.startedAt, NOW)
    assert.equal(lock.release(), true)
  }
})

test('release never removes a lock now owned by another owner', (t) => {
  const home = makeHome(t)
  const lock = acquireServiceLock({
    appHome: home,
    pid: 1111,
    now: () => NOW,
    isPidAlive: () => false,
  })
  assert.equal(lock.acquired, true)

  // 另一个进程接管：不同 PID
  const other = { pid: 2222, startedAt: NOW + 10, token: 'other-token' }
  writeFileSync(lockPathOf(home), JSON.stringify(other), 'utf8')
  assert.equal(lock.release(), false)
  assert.deepEqual(readLock(home), other)

  // 即便 PID 与时间戳碰巧相同，token 不同也不能删
  const samePidOtherToken = { pid: 1111, startedAt: NOW, token: 'different-token' }
  writeFileSync(lockPathOf(home), JSON.stringify(samePidOtherToken), 'utf8')
  assert.equal(lock.release(), false)
  assert.deepEqual(readLock(home), samePidOtherToken)
})

test('release is safe when the lock file was already removed', (t) => {
  const home = makeHome(t)
  const lock = acquireServiceLock({
    appHome: home,
    pid: 3131,
    now: () => NOW,
    isPidAlive: () => false,
  })
  rmSync(lockPathOf(home), { force: true })
  assert.equal(lock.release(), false)
  assert.equal(lock.release(), false)
})

test('rejects invalid inputs and symlinked lock directories escaping appHome', (t) => {
  assert.throws(() => acquireServiceLock({}), TypeError)
  assert.throws(() => acquireServiceLock({ appHome: '' }), TypeError)
  assert.throws(() => acquireServiceLock({ appHome: '/tmp/x\0y' }), TypeError)

  if (process.platform !== 'win32') {
    const home = makeHome(t)
    const outside = mkdtempSync(join(tmpdir(), 'bili-lock-outside-'))
    t.after(() => rmSync(outside, { recursive: true, force: true }))
    symlinkSync(outside, join(home, 'state'))
    assert.throws(
      () => acquireServiceLock({ appHome: home, pid: 100, now: () => NOW, isPidAlive: () => false }),
      /path escapes appHome/,
    )
    assert.equal(existsSync(join(outside, 'service.lock')), false)
  }
})

test('defaultIsPidAlive reports current PID alive, dead child and invalid PIDs dead', async (t) => {
  const home = makeHome(t)
  assert.equal(defaultIsPidAlive(process.pid), true)
  assert.equal(defaultIsPidAlive(0), false)
  assert.equal(defaultIsPidAlive(-1), false)
  assert.equal(defaultIsPidAlive(1.5), false)
  assert.equal(defaultIsPidAlive('123'), false)

  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  await waitForExit(child)
  assert.equal(defaultIsPidAlive(child.pid), false)

  // 默认探测也会被 acquireServiceLock 使用：用刚退出的子进程 PID 造一条死锁
  writeLock(home, { pid: child.pid, startedAt: NOW, token: 'dead-child-token' })
  const lock = acquireServiceLock({ appHome: home, pid: process.pid, now: () => NOW })
  assert.equal(lock.acquired, true)
  assert.equal(lock.release(), true)
})
