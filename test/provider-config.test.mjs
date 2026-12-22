// node --test test/provider-config.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { loadProviderConfig } from '../lib/provider-config.mjs'
import { createOpenAICompatibleProvider } from '../lib/provider/openai-compatible.mjs'
import { clampConfigPatch, loadConfig, saveConfig } from '../lib/config-store.mjs'

const SECRET = 'sk-provider-config-test-secret-123456789'
const ENV = Object.freeze({ BILI_AGENT_API_KEY: SECRET })
const BASE_CONFIG = Object.freeze({
  providerBaseUrl: 'https://api.example.test/v1',
  providerModel: 'test-model',
})

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-provider-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function assertNoSecretLogged(fn) {
  const logs = []
  const original = {}
  for (const method of ['log', 'error', 'warn', 'info', 'debug']) {
    original[method] = console[method]
    console[method] = (...args) => logs.push(args.map(String).join(' '))
  }
  try {
    const result = await fn()
    assert.equal(logs.join('\n').includes(SECRET), false, 'API key must never be logged')
    return result
  } finally {
    for (const method of Object.keys(original)) console[method] = original[method]
  }
}

test('valid config: HTTPS base URL, model, and env key produce configured provider config', async () => {
  const loaded = await assertNoSecretLogged(() => loadProviderConfig({ config: BASE_CONFIG, env: ENV }))
  assert.equal(loaded.configured, true)
  assert.equal(loaded.baseUrl, 'https://api.example.test/v1')
  assert.equal(loaded.model, 'test-model')
  assert.equal(loaded.apiKey, SECRET)
  assert.equal(loaded.supportsImages, false)
  assert.equal(Object.isFrozen(loaded), true)
})

test('env provider base URL / model / images override config (project .env deployment)', () => {
  const loaded = loadProviderConfig({
    config: {},
    env: {
      BILI_AGENT_API_KEY: SECRET,
      BILI_PROVIDER_BASE_URL: 'https://api.deepseek.com',
      BILI_PROVIDER_MODEL: 'deepseek-flash',
      BILI_PROVIDER_SUPPORTS_IMAGES: 'true',
    },
  })
  assert.equal(loaded.configured, true)
  assert.equal(loaded.baseUrl, 'https://api.deepseek.com/')
  assert.equal(loaded.model, 'deepseek-flash')
  assert.equal(loaded.supportsImages, true)
  assert.equal(loaded.apiKey, SECRET)

  const falseImages = loadProviderConfig({
    config: { ...BASE_CONFIG, providerSupportsImages: true },
    env: { BILI_AGENT_API_KEY: SECRET, BILI_PROVIDER_SUPPORTS_IMAGES: 'false' },
  })
  assert.equal(falseImages.supportsImages, false)
  assert.equal(falseImages.baseUrl, 'https://api.example.test/v1')
  assert.equal(falseImages.model, 'test-model')

  const badEnvBase = loadProviderConfig({
    config: BASE_CONFIG,
    env: { BILI_AGENT_API_KEY: SECRET, BILI_PROVIDER_BASE_URL: 'ftp://nope' },
  })
  assert.equal(badEnvBase.configured, false)
  assert.equal(badEnvBase.baseUrl, '')
})

test('missing key in env: not configured, apiKey empty, safe fields still available', async () => {
  for (const env of [
    {},
    { BILI_AGENT_API_KEY: '' },
    { BILI_AGENT_API_KEY: '   ' },
    { OTHER_API_KEY: SECRET },
    { BILI_AGENT_API_KEY: 12345 },
  ]) {
    const loaded = await assertNoSecretLogged(() => loadProviderConfig({ config: BASE_CONFIG, env }))
    assert.equal(loaded.configured, false)
    assert.equal(loaded.apiKey, '')
    assert.equal(loaded.baseUrl, 'https://api.example.test/v1')
    assert.equal(loaded.model, 'test-model')
  }
})

test('API key is read only from BILI_AGENT_API_KEY env; secret fields in config are ignored', () => {
  const loaded = loadProviderConfig({
    config: {
      ...BASE_CONFIG,
      apiKey: 'sk-from-config-should-be-ignored',
      BILI_AGENT_API_KEY: 'sk-from-config-should-be-ignored',
      token: 'tok-from-config',
    },
    env: {},
  })
  assert.equal(loaded.configured, false)
  assert.equal(loaded.apiKey, '')
  assert.equal(JSON.stringify(loaded).includes('sk-from-config'), false)
})

test('env key is trimmed and keys with control characters are rejected', () => {
  const trimmed = loadProviderConfig({
    config: BASE_CONFIG,
    env: { BILI_AGENT_API_KEY: `  ${SECRET}\n` },
  })
  assert.equal(trimmed.configured, true)
  assert.equal(trimmed.apiKey, SECRET)

  for (const bad of [`${SECRET}\r\nX-Injected: 1`, `sk-abc\ndef`, 'sk-abc\tdef', 'sk-abc\u0000']) {
    const loaded = loadProviderConfig({ config: BASE_CONFIG, env: { BILI_AGENT_API_KEY: bad } })
    assert.equal(loaded.configured, false)
    assert.equal(loaded.apiKey, '')
  }
})

test('empty or whitespace model: not configured, model empty', () => {
  for (const providerModel of ['', '   ', undefined, null]) {
    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerModel },
      env: ENV,
    })
    assert.equal(loaded.configured, false)
    assert.equal(loaded.model, '')
    assert.equal(loaded.apiKey, SECRET)
  }
  const missing = loadProviderConfig({
    config: { providerBaseUrl: BASE_CONFIG.providerBaseUrl },
    env: ENV,
  })
  assert.equal(missing.configured, false)
  assert.equal(missing.model, '')
})

test('invalid base URL: not configured and baseUrl cleared', () => {
  for (const providerBaseUrl of ['not a url', '://missing', 'https://', '   ', undefined]) {
    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerBaseUrl },
      env: ENV,
    })
    assert.equal(loaded.configured, false)
    assert.equal(loaded.baseUrl, '')
    assert.equal(loaded.apiKey, SECRET)
  }
})

test('non-HTTPS URLs are rejected by default and when the insecure flag is off', () => {
  for (const providerBaseUrl of [
    'http://api.example.test/v1',
    'ftp://api.example.test/v1',
    'file:///etc/passwd',
    'ws://api.example.test/v1',
  ]) {
    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerBaseUrl, allowInsecureLocalProvider: false },
      env: ENV,
    })
    assert.equal(loaded.configured, false, `${providerBaseUrl} must be rejected`)
    assert.equal(loaded.baseUrl, '')
  }
})

test('allowInsecureLocalProvider allows HTTP only for loopback hosts', () => {
  const allowed = [
    'http://localhost:11434/v1',
    'http://127.0.0.1:11434/v1',
    'http://[::1]:11434/v1',
  ]
  for (const providerBaseUrl of allowed) {
    const denied = loadProviderConfig({
      config: { ...BASE_CONFIG, providerBaseUrl, allowInsecureLocalProvider: false },
      env: ENV,
    })
    assert.equal(denied.configured, false, `${providerBaseUrl} must be denied without explicit flag`)
    assert.equal(denied.baseUrl, '')

    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerBaseUrl, allowInsecureLocalProvider: true },
      env: ENV,
    })
    assert.equal(loaded.configured, true, `${providerBaseUrl} must be allowed with explicit flag`)
    assert.equal(loaded.baseUrl, providerBaseUrl)
  }

  for (const providerBaseUrl of [
    'http://api.example.test/v1',
    'http://localhost.evil.test/v1',
    'http://127.0.0.1.evil.test/v1',
    'http://127.0.0.2:11434/v1',
    'http://0.0.0.0:11434/v1',
    'http://[::1]:11434.evil.test/v1',
  ]) {
    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerBaseUrl, allowInsecureLocalProvider: true },
      env: ENV,
    })
    assert.equal(loaded.configured, false, `${providerBaseUrl} must stay rejected`)
    assert.equal(loaded.baseUrl, '')
  }

  const httpsLoopback = loadProviderConfig({
    config: { ...BASE_CONFIG, providerBaseUrl: 'https://localhost:8443/v1' },
    env: ENV,
  })
  assert.equal(httpsLoopback.configured, true)
  assert.equal(httpsLoopback.baseUrl, 'https://localhost:8443/v1')
})

test('URLs with embedded credentials are rejected', () => {
  const loaded = loadProviderConfig({
    config: {
      ...BASE_CONFIG,
      providerBaseUrl: 'https://user:pass@api.example.test/v1',
    },
    env: ENV,
  })
  assert.equal(loaded.configured, false)
  assert.equal(loaded.baseUrl, '')
})

test('base URL query strings are rejected so secret-looking query params never appear in output or config', (t) => {
  const secret = 'sk-query-secret-123456789'
  for (const providerBaseUrl of [
    `https://api.example.test/v1?api_key=${secret}`,
    `https://api.example.test/v1?token=${secret}&x=1`,
    `https://api.example.test/v1?api-key=${secret}#frag`,
  ]) {
    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerBaseUrl },
      env: ENV,
    })
    assert.equal(loaded.configured, false, `${providerBaseUrl} must be rejected`)
    assert.equal(loaded.baseUrl, '')
    const json = JSON.stringify(loaded)
    assert.equal(json.includes(secret), false)
    assert.equal(json.includes('api_key'), false)
    assert.equal(json.includes('token'), false)
  }

  // The same scrubbing applies on the config-store path used by
  // bili_config_get / bili_status / bili_diagnose.
  const home = tempHome(t)
  const saved = saveConfig(home, {
    ...BASE_CONFIG,
    providerBaseUrl: `https://api.example.test/v1?api_key=${secret}`,
  })
  assert.equal(saved.providerBaseUrl, '')
  assert.equal(JSON.stringify(saved).includes(secret), false)
  const raw = readFileSync(join(home, 'config.json'), 'utf8')
  assert.equal(raw.includes(secret), false)
  const cfg = loadConfig(home)
  assert.equal(cfg.providerBaseUrl, '')
  assert.equal(JSON.stringify(cfg).includes(secret), false)

  const clean = loadProviderConfig({
    config: { ...BASE_CONFIG, providerBaseUrl: 'https://api.example.test/v1' },
    env: ENV,
  })
  assert.equal(clean.configured, true)
  assert.equal(clean.baseUrl, 'https://api.example.test/v1')
})

test('valid base URL is canonicalized (trim, lowercase scheme/host, hash removed)', () => {
  const loaded = loadProviderConfig({
    config: {
      ...BASE_CONFIG,
      providerBaseUrl: '  HTTPS://API.Example.TEST/v1#fragment  ',
    },
    env: ENV,
  })
  assert.equal(loaded.configured, true)
  assert.equal(loaded.baseUrl, 'https://api.example.test/v1')
})

test('image capability is default-off and opt-in only with boolean true', () => {
  const off = loadProviderConfig({ config: BASE_CONFIG, env: ENV })
  assert.equal(off.supportsImages, false)

  const on = loadProviderConfig({
    config: { ...BASE_CONFIG, providerSupportsImages: true },
    env: ENV,
  })
  assert.equal(on.supportsImages, true)
  assert.equal(on.configured, true)

  for (const providerSupportsImages of ['true', 1, 'yes', {}, null]) {
    const loaded = loadProviderConfig({
      config: { ...BASE_CONFIG, providerSupportsImages },
      env: ENV,
    })
    assert.equal(loaded.supportsImages, false)
  }
})

test('environment injection: custom env overrides process.env; default uses process.env', () => {
  const previous = process.env.BILI_AGENT_API_KEY
  process.env.BILI_AGENT_API_KEY = 'sk-from-process-env'
  try {
    const injected = loadProviderConfig({
      config: BASE_CONFIG,
      env: { BILI_AGENT_API_KEY: SECRET },
    })
    assert.equal(injected.apiKey, SECRET)
    assert.equal(injected.configured, true)
    assert.equal(JSON.stringify(injected).includes('sk-from-process-env'), false)

    const ignored = loadProviderConfig({ config: BASE_CONFIG, env: {} })
    assert.equal(ignored.apiKey, '')
    assert.equal(ignored.configured, false)

    const fromProcess = loadProviderConfig({ config: BASE_CONFIG })
    assert.equal(fromProcess.apiKey, 'sk-from-process-env')
    assert.equal(fromProcess.configured, true)
  } finally {
    if (previous === undefined) delete process.env.BILI_AGENT_API_KEY
    else process.env.BILI_AGENT_API_KEY = previous
  }
})

test('redacted serialization: secret is non-enumerable, omitted from JSON/spread/inspect, but accessible explicitly', async () => {
  const loaded = await assertNoSecretLogged(() => loadProviderConfig({ config: BASE_CONFIG, env: ENV }))

  assert.equal(loaded.apiKey, SECRET)
  assert.equal(Object.keys(loaded).includes('apiKey'), false)
  assert.equal(Object.prototype.propertyIsEnumerable.call(loaded, 'apiKey'), false)
  assert.equal(loaded.hasApiKey, true)

  const spread = { ...loaded }
  assert.equal('apiKey' in spread, false)
  assert.equal(JSON.stringify(spread).includes(SECRET), false)

  const json = JSON.stringify(loaded)
  assert.equal(json.includes(SECRET), false)
  const parsed = JSON.parse(json)
  assert.equal('apiKey' in parsed, false)
  assert.equal(parsed.hasApiKey, true)
  assert.equal(parsed.baseUrl, 'https://api.example.test/v1')
  assert.equal(parsed.model, 'test-model')
  assert.equal(parsed.supportsImages, false)
  assert.equal(parsed.configured, true)

  const nested = JSON.stringify({ provider: loaded, meta: { configured: loaded.configured } })
  assert.equal(nested.includes(SECRET), false)

  assert.equal(inspect(loaded).includes(SECRET), false)
  assert.equal(inspect(loaded, { showHidden: false }).includes(SECRET), false)

  const noKey = loadProviderConfig({ config: BASE_CONFIG, env: {} })
  assert.equal(noKey.hasApiKey, false)
  assert.equal(JSON.parse(JSON.stringify(noKey)).hasApiKey, false)
})

test('loaded config plugs directly into the OpenAI-compatible provider adapter', async () => {
  const loaded = loadProviderConfig({
    config: { ...BASE_CONFIG, providerSupportsImages: true },
    env: ENV,
  })
  const calls = []
  const provider = createOpenAICompatibleProvider({
    ...loaded,
    apiKey: loaded.apiKey,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
        }),
      }
    },
  })
  assert.deepEqual(provider.capabilities(), { tools: true, images: true, parallelToolCalls: false })
  assert.equal(createOpenAICompatibleProvider(loaded).capabilities().images, true)

  const result = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(result.assistantMessage, 'ok')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.example.test/v1/chat/completions')
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`)
})

test('empty / missing config input returns unconfigured defaults without throwing', () => {
  for (const config of [undefined, null, {}, 'bogus']) {
    const loaded = loadProviderConfig({ config, env: {} })
    assert.equal(loaded.configured, false)
    assert.equal(loaded.baseUrl, '')
    assert.equal(loaded.model, '')
    assert.equal(loaded.apiKey, '')
    assert.equal(loaded.supportsImages, false)
  }
})

test('config.json never stores API keys, and loadConfig never returns them to config-get callers', (t) => {
  const home = tempHome(t)
  saveConfig(home, {
    ...BASE_CONFIG,
    providerSupportsImages: true,
    allowInsecureLocalProvider: true,
    apiKey: SECRET,
    providerApiKey: SECRET,
    BILI_AGENT_API_KEY: SECRET,
    accessToken: SECRET,
  })

  const raw = readFileSync(join(home, 'config.json'), 'utf8')
  assert.equal(raw.includes(SECRET), false)
  assert.equal(raw.includes('apiKey'), false)
  assert.equal(raw.includes('BILI_AGENT_API_KEY'), false)
  assert.equal(raw.includes('accessToken'), false)

  const disk = JSON.parse(raw)
  assert.equal(disk.providerBaseUrl, BASE_CONFIG.providerBaseUrl)
  assert.equal(disk.providerModel, BASE_CONFIG.providerModel)
  assert.equal(disk.providerSupportsImages, true)
  assert.equal(disk.allowInsecureLocalProvider, true)

  const cfg = loadConfig(home)
  assert.equal('apiKey' in cfg, false)
  assert.equal('providerApiKey' in cfg, false)
  assert.equal('BILI_AGENT_API_KEY' in cfg, false)
  assert.equal(JSON.stringify(cfg).includes(SECRET), false)

  const loaded = loadProviderConfig({ config: cfg, env: ENV })
  assert.equal(loaded.configured, true)
  assert.equal(loaded.apiKey, SECRET)
  assert.equal(loaded.supportsImages, true)
  assert.equal(JSON.stringify(loaded).includes(SECRET), false)
})

test('secret patches are rejected by clampConfigPatch and never persisted', (t) => {
  assert.deepEqual(clampConfigPatch({ apiKey: SECRET }), {})
  assert.deepEqual(clampConfigPatch({ BILI_AGENT_API_KEY: SECRET }), {})
  assert.deepEqual(
    clampConfigPatch({ apiKey: SECRET, providerBaseUrl: 'https://api.example.test/v1' }),
    { providerBaseUrl: 'https://api.example.test/v1' },
  )

  const home = tempHome(t)
  saveConfig(home, { providerBaseUrl: 'https://api.example.test/v1', providerModel: 'test-model' })
  const saved = saveConfig(home, { apiKey: SECRET, providerApiKey: SECRET, token: SECRET })
  assert.equal('apiKey' in saved, false)
  assert.equal('providerApiKey' in saved, false)
  assert.equal('token' in saved, false)
  assert.equal(readFileSync(join(home, 'config.json'), 'utf8').includes(SECRET), false)

  // A hand-edited config.json with a secret is scrubbed on read.
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ ...BASE_CONFIG, apiKey: SECRET }),
    'utf8',
  )
  const cfg = loadConfig(home)
  assert.equal('apiKey' in cfg, false)
  assert.equal(JSON.stringify(cfg).includes(SECRET), false)
})
