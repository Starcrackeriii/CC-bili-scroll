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

/** 启动多个子进程：全部 ready 后同时抢锁，全部拿到结果后再统一释放。 */
function raceReclaimWorkers(t, home, count = 6) {
  const moduleUrl = new URL('../lib/service-lock.mjs', import.meta.url).href
  const script = [
    `import { acquireServiceLock } from ${JSON.stringify(moduleUrl)};`,
    'const [appHome] = process.argv.slice(1);',
    "process.stdout.write(JSON.stringify({ event: 'ready' }) + '\\n');",
    "process.stdin.setEncoding('utf8');",
    "await new Promise((resolve) => { process.stdin.once('data', () => resolve()); });",
    'process.stdin.pause();',
    'let lock = null;',
    'let result;',
    'try {',
    '  lock = acquireServiceLock({ appHome });',
    '  result = { event: \'result\', ok: true, pid: process.pid, acquired: lock.acquired, ownerPid: lock.owner?.pid ?? null };',
    '} catch (err) {',
    '  result = { event: \'result\', ok: false, pid: process.pid, message: String(err?.message ?? err) };',
    '}',
    'process.stdout.write(JSON.stringify(result) + \'\\n\');',
    "await new Promise((resolve) => { process.stdin.once('data', () => resolve()); process.stdin.resume(); });",
    'if (lock?.acquired) lock.release();',
    "process.stdout.write(JSON.stringify({ event: 'done' }) + '\\n');",
  ].join('\n')
  const children = Array.from({ length: count }, () => spawn(
    process.execPath,
    ['--input-type=module', '-e', script, home],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  ))
  t.after(() => {
    for (const child of children) {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      }
    }
  })
  return new Promise((resolve, reject) => {
    const buffers = new Array(count).fill('')
    const errOut = new Array(count).fill('')
    const ready = new Array(count).fill(false)
    const results = new Array(count).fill(null)
    let resultsSeen = 0
    let closed = 0
    let started = false
    let released = false
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        for (const child of children) {
          try { child.kill('SIGKILL') } catch { /* 已退出 */ }
        }
        reject(err)
      } else {
        resolve(value)
      }
    }
    const timer = setTimeout(() => finish(new Error('reclaim race workers timed out')), 15000)
    children.forEach((child, i) => {
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffers[i] += chunk
        let newline
        while ((newline = buffers[i].indexOf('\n')) >= 0) {
          const line = buffers[i].slice(0, newline).trim()
          buffers[i] = buffers[i].slice(newline + 1)
          if (!line) continue
          let msg
          try {
            msg = JSON.parse(line)
          } catch {
            return finish(new Error(`worker ${i} produced invalid output: ${line}`))
          }
          if (msg.event === 'ready') {
            ready[i] = true
            if (!started && ready.every(Boolean)) {
              started = true
              for (const c of children) c.stdin.write('go\n')
            }
          } else if (msg.event === 'result') {
            results[i] = msg
            resultsSeen++
            if (resultsSeen === count && !released) {
              released = true
              for (const c of children) c.stdin.end('release\n')
            }
          }
        }
      })
      child.stderr.on('data', (chunk) => { errOut[i] += chunk })
      child.on('error', (err) => finish(err))
      child.on('close', (code) => {
        if (settled) return
        if (code !== 0) return finish(new Error(`worker ${i} exited ${code}: ${errOut[i]}`))
        closed++
        if (closed === count) finish(null, results)
      })
    })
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

test('stale or corrupt reclaim mutex sidecar is cleaned up during recovery', (t) => {
  const home = makeHome(t)
  const reclaimPath = `${lockPathOf(home)}.reclaim`
  const staleLock = { pid: 999001, startedAt: NOW - 1000, token: 'dead-lock-owner' }

  // 持有者已死且过旧的旁路互斥
  writeLock(home, staleLock)
  writeFileSync(reclaimPath, JSON.stringify({ pid: 999002, startedAt: NOW - STALE_LOCK_AGE_MS * 2, token: 'dead-mutex' }), 'utf8')
  let lock = acquireServiceLock({ appHome: home, pid: 1234, now: () => NOW, isPidAlive: () => false })
  assert.equal(lock.acquired, true)
  assert.equal(lock.owner.pid, 1234)
  assert.equal(existsSync(reclaimPath), false)
  assert.equal(lock.release(), true)

  // 损坏的旁路互斥
  writeLock(home, staleLock)
  writeFileSync(reclaimPath, 'not json {', 'utf8')
  lock = acquireServiceLock({ appHome: home, pid: 2345, now: () => NOW, isPidAlive: () => false })
  assert.equal(lock.acquired, true)
  assert.equal(lock.owner.pid, 2345)
  assert.equal(existsSync(reclaimPath), false)
  assert.equal(lock.release(), true)
  assert.equal(existsSync(reclaimPath), false)
})

test('live reclaim mutex holder blocks reclaim within bounded wait and its sidecar is preserved', (t) => {
  const home = makeHome(t)
  const reclaimPath = `${lockPathOf(home)}.reclaim`
  writeLock(home, { pid: 999003, startedAt: NOW - 1000, token: 'dead-lock-owner' })
  const sidecar = { pid: 888004, startedAt: NOW - 1000, token: 'live-mutex-owner' }
  writeFileSync(reclaimPath, JSON.stringify(sidecar), 'utf8')
  const lockBefore = readFileSync(lockPathOf(home), 'utf8')

  const startedAt = Date.now()
  const lock = acquireServiceLock({
    appHome: home,
    pid: 1234,
    now: () => NOW,
    isPidAlive: (pid) => pid === 888004,
  })
  const elapsed = Date.now() - startedAt

  assert.equal(lock.acquired, false)
  assert.equal(lock.owner.pid, 999003)
  assert.ok(elapsed >= 50, 'should have waited/backed off instead of immediately giving up')
  assert.ok(elapsed < 5000, 'wait must be bounded')
  assert.equal(readFileSync(reclaimPath, 'utf8'), JSON.stringify(sidecar))
  assert.equal(readFileSync(lockPathOf(home), 'utf8'), lockBefore)
})

test('concurrent reclaim of one stale lock never lets two processes both acquire', async (t) => {
  const home = makeHome(t)
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  await waitForExit(dead)
  writeLock(home, { pid: dead.pid, startedAt: Date.now(), token: 'dead-reclaim-owner' })

  const results = await raceReclaimWorkers(t, home, 6)
  for (const [i, result] of results.entries()) {
    assert.equal(result.ok, true, `worker ${i} failed: ${result.message}`)
  }
  const winners = results.filter((r) => r.acquired)
  assert.equal(winners.length, 1, `expected exactly one winner, got ${JSON.stringify(results)}`)
  for (const result of results) {
    if (!result.acquired) assert.equal(result.ownerPid, winners[0].pid)
  }
  assert.equal(existsSync(lockPathOf(home)), false)
  assert.equal(existsSync(`${lockPathOf(home)}.reclaim`), false)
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
