import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createUpdater,
  LATEST_RELEASE_URL,
  UPDATE_REPOSITORY,
  UPDATE_TIMEOUT_MS,
} from '../lib/updater.mjs'

const FIXED_URL = 'https://api.github.com/repos/Starcrackeriii/awesome-bilibili-bot/releases/latest'

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() { return body },
  }
}

function makeFetch(response) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    if (response instanceof Error) throw response
    return typeof response === 'function' ? response(url, options) : response
  }
  return { calls, fetchImpl }
}

test('uses only the fixed repository release endpoint with no user-supplied URL', () => {
  assert.equal(UPDATE_REPOSITORY, 'Starcrackeriii/awesome-bilibili-bot')
  assert.equal(LATEST_RELEASE_URL, FIXED_URL)
  assert.equal(UPDATE_TIMEOUT_MS, 8000)
})

test('reports a newer latest release with the fixed source and only performs one GET', async () => {
  const { calls, fetchImpl } = makeFetch(jsonResponse(
    { tag_name: 'v2.6.0', html_url: 'https://github.com/Starcrackeriii/awesome-bilibili-bot/releases/tag/v2.6.0' },
  ))
  const updater = createUpdater({ currentVersion: '2.5.0', fetchImpl })
  const result = await updater.check()

  assert.equal(result.ok, true)
  assert.equal(result.current, '2.5.0')
  assert.equal(result.latest, '2.6.0')
  assert.equal(result.hasNew, true)
  assert.equal(result.source, 'github')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, FIXED_URL)
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.headers.accept, 'application/vnd.github+json')
  assert.ok(calls[0].options.signal, 'request must carry an abort signal')
})

test('ignores any repository or URL options and check() arguments', async () => {
  const { calls, fetchImpl } = makeFetch(jsonResponse({ tag_name: 'v2.6.0' }))
  const updater = createUpdater({
    currentVersion: '2.5.0',
    fetchImpl,
    repository: 'evil/repo',
    url: 'https://evil.example/releases/latest',
    endpoint: 'https://evil.example/endpoint',
  })
  await updater.check('https://evil.example/override')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, FIXED_URL)
  assert.equal(calls[0].url.includes('evil'), false)
})

test('reports already-current and older latest versions without claiming an update', async () => {
  for (const tag of ['v2.5.0', '2.5.0', 'v2.4.9', 'v2.5.0-rc.1']) {
    const { fetchImpl } = makeFetch(jsonResponse({ tag_name: tag }))
    const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl }).check()
    assert.equal(result.ok, true, tag)
    assert.equal(result.hasNew, false, tag)
    assert.equal(result.current, '2.5.0', tag)
    assert.equal(result.source, 'github', tag)
  }
})

test('compares prerelease and release versions correctly', async () => {
  const newerPrerelease = createUpdater({
    currentVersion: '2.5.0',
    fetchImpl: makeFetch(jsonResponse({ tag_name: 'v2.6.0-rc.1' })).fetchImpl,
  })
  const a = await newerPrerelease.check()
  assert.equal(a.latest, '2.6.0-rc.1')
  assert.equal(a.hasNew, true)

  const releaseBeatsPrerelease = createUpdater({
    currentVersion: '2.6.0-rc.1',
    fetchImpl: makeFetch(jsonResponse({ tag_name: 'v2.6.0' })).fetchImpl,
  })
  const b = await releaseBeatsPrerelease.check()
  assert.equal(b.hasNew, true)
})

test('network failure returns a structured error instead of throwing', async () => {
  const { fetchImpl } = makeFetch(new Error('connect ECONNREFUSED 127.0.0.1'))
  const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl }).check()

  assert.equal(result.ok, false)
  assert.equal(result.current, '2.5.0')
  assert.equal(result.latest, '')
  assert.equal(result.hasNew, false)
  assert.equal(result.source, 'github')
  assert.equal(result.error.code, 'network')
  assert.match(result.error.message, /ECONNREFUSED/)
})

test('HTTP error status returns a structured http_error without parsing the body', async () => {
  let jsonCalled = false
  const fetchImpl = async () => ({
    ok: false,
    status: 503,
    async json() { jsonCalled = true; return { tag_name: 'v9.9.9' } },
  })
  const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl }).check()

  assert.equal(result.ok, false)
  assert.equal(result.hasNew, false)
  assert.equal(result.error.code, 'http_error')
  assert.equal(result.error.status, 503)
  assert.equal(jsonCalled, false)
})

test('timeout aborts the request and returns a structured timeout error', async () => {
  let aborted = false
  let signalSeen = null
  const fetchImpl = async (_url, { signal }) => {
    signalSeen = signal
    signal.addEventListener('abort', () => { aborted = true })
    return await new Promise(() => {})   // ignores abort and never settles
  }
  const started = Date.now()
  const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl, timeoutMs: 25 }).check()
  const elapsed = Date.now() - started

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.equal(result.hasNew, false)
  assert.equal(aborted, true)
  assert.ok(signalSeen, 'fetch must receive an abort signal')
  assert.ok(elapsed < 2000, `expected bounded timeout, took ${elapsed}ms`)
})

test('timeout also bounds a hanging response body', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() { return await new Promise(() => {}) },
  })
  const started = Date.now()
  const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl, timeoutMs: 25 }).check()
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.ok(Date.now() - started < 2000)
})

test('rejects malformed, missing, or non-string release tags', async () => {
  for (const body of [
    {},
    { tag_name: '' },
    { tag_name: 'latest' },
    { tag_name: 'v1.2' },
    { tag_name: 'v1.2.3.4' },
    { tag_name: 'v1.2.3 evil' },
    { tag_name: 123 },
    null,
    [],
  ]) {
    const { fetchImpl } = makeFetch(jsonResponse(body))
    const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl }).check()
    assert.equal(result.ok, false, JSON.stringify(body))
    assert.equal(result.latest, '', JSON.stringify(body))
    assert.equal(result.hasNew, false, JSON.stringify(body))
    assert.equal(result.error.code, 'invalid_release', JSON.stringify(body))
  }
})

test('malformed JSON response returns a structured error', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() { throw new SyntaxError('Unexpected token < in JSON') },
  })
  const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl }).check()

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'invalid_response')
  assert.equal(result.hasNew, false)
})

test('invalid currentVersion or missing fetch implementation fails closed without requests', async () => {
  const { calls, fetchImpl } = makeFetch(jsonResponse({ tag_name: 'v2.6.0' }))
  const badCurrent = await createUpdater({ currentVersion: 'not-a-version', fetchImpl }).check()
  assert.equal(badCurrent.ok, false)
  assert.equal(badCurrent.error.code, 'invalid_version')
  assert.equal(calls.length, 0)

  const noFetch = await createUpdater({ currentVersion: '2.5.0', fetchImpl: null }).check()
  assert.equal(noFetch.ok, false)
  assert.equal(noFetch.error.code, 'unavailable')
})

test('never downloads or exposes an upgrade action', async () => {
  const { calls, fetchImpl } = makeFetch(jsonResponse({
    tag_name: 'v9.9.9',
    assets: [{ browser_download_url: 'https://example.test/pkg.tgz' }],
  }))
  const result = await createUpdater({ currentVersion: '2.5.0', fetchImpl }).check()

  assert.equal(result.hasNew, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, FIXED_URL)
  assert.equal(JSON.stringify(result).includes('browser_download_url'), false)
  assert.equal(typeof result.download, 'undefined')
  assert.equal(typeof result.upgrade, 'undefined')
})
