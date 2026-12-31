// node --test test/app-home.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute, win32 } from 'node:path'
import { resolveAppHome } from '../lib/app-home.mjs'

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-app-home-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('显式 override 优先于 BILI_DUTY_HOME、平台数据目录和兜底路径', (t) => {
  const root = tempRoot(t)
  const override = join(root, 'override')
  const got = resolveAppHome({
    platform: 'linux',
    override,
    homeDir: join(root, 'home'),
    env: {
      BILI_DUTY_HOME: join(root, 'from-env'),
      XDG_DATA_HOME: join(root, 'xdg'),
    },
  })
  assert.equal(got, override)
})

test('空白 override 不算数，退回 BILI_DUTY_HOME', (t) => {
  const root = tempRoot(t)
  const fromEnv = join(root, 'from-env')
  const got = resolveAppHome({
    platform: 'linux',
    override: '   ',
    homeDir: join(root, 'home'),
    env: { BILI_DUTY_HOME: fromEnv, XDG_DATA_HOME: join(root, 'xdg') },
  })
  assert.equal(got, fromEnv)
})

test('BILI_DUTY_HOME 优先于 XDG_DATA_HOME / LOCALAPPDATA', (t) => {
  const root = tempRoot(t)
  const custom = join(root, 'custom')
  const linuxGot = resolveAppHome({
    platform: 'linux',
    homeDir: join(root, 'home'),
    env: { BILI_DUTY_HOME: custom, XDG_DATA_HOME: join(root, 'xdg') },
  })
  assert.equal(linuxGot, custom)

  const winCustom = win32.join(root, 'custom')
  const winGot = resolveAppHome({
    platform: 'win32',
    homeDir: win32.join(root, 'home'),
    env: { BILI_DUTY_HOME: winCustom, LOCALAPPDATA: win32.join(root, 'local') },
  })
  assert.equal(winGot, winCustom)
})

test('没有 override / BILI_DUTY_HOME 时，默认 app home 就是项目目录本身', (t) => {
  const root = tempRoot(t)
  const project = join(root, 'awesome-bilibili-bot')
  const got = resolveAppHome({
    platform: 'linux',
    homeDir: join(root, 'home'),
    env: { XDG_DATA_HOME: join(root, 'xdg') },
    packageRoot: project,
  })
  assert.equal(got, project)
})

test('Linux 上 XDG_DATA_HOME 之下建 awesome-bilibili-bot 目录', (t) => {
  const root = tempRoot(t)
  const xdg = join(root, 'xdg')
  const got = resolveAppHome({
    platform: 'linux',
    homeDir: join(root, 'home'),
    env: { XDG_DATA_HOME: xdg },
    packageRoot: join(root, 'node_modules', 'awesome-bilibili-bot'),
  })
  assert.equal(got, join(xdg, 'awesome-bilibili-bot'))
})

test('Windows 上 LOCALAPPDATA 之下建 awesome-bilibili-bot 目录，且不用 XDG_DATA_HOME', (t) => {
  const root = tempRoot(t)
  const local = win32.join(root, 'local')
  const got = resolveAppHome({
    platform: 'win32',
    homeDir: win32.join(root, 'home'),
    env: { LOCALAPPDATA: local, XDG_DATA_HOME: join(root, 'xdg') },
    packageRoot: win32.join(root, 'node_modules', 'awesome-bilibili-bot'),
  })
  assert.equal(got, win32.join(local, 'awesome-bilibili-bot'))
  assert.ok(got.includes('awesome-bilibili-bot'))
})

test('Linux 兜底：<homeDir>/.local/share/awesome-bilibili-bot', (t) => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const got = resolveAppHome({
    platform: 'linux',
    homeDir: home,
    env: {},
    packageRoot: join(root, 'node_modules', 'awesome-bilibili-bot'),
  })
  assert.equal(got, join(home, '.local', 'share', 'awesome-bilibili-bot'))
})

test('Windows 兜底：<homeDir>\\AppData\\Local\\awesome-bilibili-bot', (t) => {
  const root = tempRoot(t)
  const home = win32.join(root, 'home')
  const got = resolveAppHome({
    platform: 'win32',
    homeDir: home,
    env: {},
    packageRoot: win32.join(root, 'node_modules', 'awesome-bilibili-bot'),
  })
  assert.equal(got, win32.join(home, 'AppData', 'Local', 'awesome-bilibili-bot'))
  assert.ok(win32.isAbsolute(got))
})

test('相对路径也会返回绝对路径（以 homeDir 为基准）', (t) => {
  const root = tempRoot(t)
  const got = resolveAppHome({
    platform: process.platform,
    override: 'relative/nested-home',
    homeDir: root,
    env: {},
  })
  assert.ok(isAbsolute(got))
  assert.equal(got, join(root, 'relative', 'nested-home'))
})

test('递归创建目录（含多级不存在目录）', (t) => {
  const root = tempRoot(t)
  const target = join(root, 'a', 'b', 'c')
  const got = resolveAppHome({
    platform: process.platform,
    override: target,
    homeDir: root,
    env: {},
  })
  assert.equal(got, target)
  assert.equal(existsSync(target), true)
  assert.equal(statSync(target).isDirectory(), true)
})

test('兜底路径同样会创建目录', (t) => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const got = resolveAppHome({
    platform: process.platform,
    homeDir: home,
    env: {},
    packageRoot: join(root, 'node_modules', 'awesome-bilibili-bot'),
  })
  const expected = process.platform === 'win32'
    ? join(home, 'AppData', 'Local', 'awesome-bilibili-bot')
    : join(home, '.local', 'share', 'awesome-bilibili-bot')
  assert.equal(got, expected)
  assert.equal(existsSync(got), true)
  assert.equal(statSync(got).isDirectory(), true)
})
