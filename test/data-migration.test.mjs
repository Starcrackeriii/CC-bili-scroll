// node --test test/data-migration.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { previewMigration, executeMigration } from '../lib/data-migration.mjs'

const ELIGIBLE = [
  'config.json',
  'bili_credential.json',
  'duty.md',
  'duty.md.new',
  'charter.sha256',
  'seen.md',
  'comments.md',
  'dm-seen.json',
  'dm-quota.json',
  'dm-deliveries.jsonl',
  'dm-others.json',
  'state.json',
  'verify-state.json',
  'local-override.json',
  'out/2026-11-07.md',
  'digest/2026-11.md',
  'seen/2026-10.md',
  'reports/BV1abcdefghJ-2026-11-07.md',
]

const NON_DATA = [
  'dm-session.json',
  'dm-lock.json',
  'uid-cache.json',
  'run-lock.json',
  'headless-overlay.yml',
  'mcp_server.py',
  'asr.py',
  'favops.py',
  'qrcode_login.png',
  'bin/uv',
  '.venv/pyvenv.cfg',
  '.venv-asr/pyvenv.cfg',
  'uv-cache/cache.bin',
  'tmp/scratch.txt',
  '.hf-cache/hub/model.bin',
  '.mig-2.0.0',
  '.diag-write-test',
  'evil.txt',
  'duty.log',
  'duty.log.1',
  'install.log',
  'asr-install.log',
  'out/not-a-date.md',
  'out/nested/2026-11-08.md',
  'digest/bad.md',
  'seen/notes.txt',
  'reports/random.md',
]

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'bili-migration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeText(root, rel, text) {
  const full = join(root, ...rel.split('/'))
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text, 'utf8')
  return full
}

function sha256OfText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sizeOfText(text) {
  return Buffer.byteLength(text, 'utf8')
}

function walkFiles(root) {
  const out = []
  const visit = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      if (err.code === 'ENOENT') return
      throw err
    }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) visit(full)
      else out.push(relative(root, full).split(sep).join('/'))
    }
  }
  visit(root)
  return out.sort()
}

function seedLegacyHome(sourceHome) {
  const contents = {}
  for (const rel of ELIGIBLE) {
    const text = rel === 'bili_credential.json'
      ? JSON.stringify({ SESSDATA: 'SESSDATA-SECRET-VALUE', bili_jct: 'bili-jct-secret', DedeUserID: '42' })
      : `fixture:${rel}\n`
    writeText(sourceHome, rel, text)
    contents[rel] = text
  }
  for (const rel of NON_DATA) writeText(sourceHome, rel, `should not migrate:${rel}\n`)
  return contents
}

function entryOf(preview, rel) {
  const entry = preview.files.find((f) => f.path === rel)
  assert.ok(entry, `preview should include ${rel}`)
  return entry
}

function isSymlinkUnsupported(err) {
  return ['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'UNKNOWN'].includes(err?.code)
}

test('preview 只读：不创建目标目录，按固定白名单列出可迁移文件与元数据', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  const contents = seedLegacyHome(sourceHome)
  // 合法文件名但本身是目录：应告警并跳过，不能递归复制
  writeText(sourceHome, 'digest/2026-12.md/inner.md', 'nested')

  const preview = previewMigration({ sourceHome, targetHome })

  assert.equal(existsSync(targetHome), false, 'preview 不能创建 targetHome')
  assert.deepEqual(preview.files.map((f) => f.path).sort(), ELIGIBLE.slice().sort())
  assert.equal(preview.conflicts.length, 0)
  assert.ok(preview.warnings.some((w) => /not a regular file/i.test(w)))

  for (const entry of preview.files) {
    assert.equal(entry.action, 'copy')
    assert.equal(entry.size, sizeOfText(contents[entry.path]))
    assert.deepEqual(Object.keys(entry).sort(), ['action', 'path', 'size', 'target'])
    assert.equal('sha256' in entry, false)
    assert.deepEqual(entry.target, { exists: false })
  }

  const serialized = JSON.stringify(preview)
  assert.equal(serialized.includes('SESSDATA-SECRET-VALUE'), false)
  assert.equal(serialized.includes('bili-jct-secret'), false)
  assert.equal(serialized.includes('fixture:config.json'), false)
  // 内容摘要也不得出现在返回元数据里
  assert.equal(serialized.includes(sha256OfText(contents['bili_credential.json'])), false)
  assert.equal(serialized.includes(sha256OfText(contents['config.json'])), false)
})

test('无冲突复制：只复制白名单数据，原文件保留', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  const contents = seedLegacyHome(sourceHome)

  const preview = previewMigration({ sourceHome, targetHome })
  const result = executeMigration({ sourceHome, targetHome, preview, confirmed: true })

  assert.deepEqual(result.copied.slice().sort(), ELIGIBLE.slice().sort())
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.backedUp, [])
  assert.deepEqual(result.errors, [])

  assert.deepEqual(walkFiles(targetHome), ELIGIBLE.slice().sort())
  for (const rel of ELIGIBLE) {
    assert.equal(readFileSync(join(targetHome, ...rel.split('/')), 'utf8'), contents[rel])
    assert.equal(readFileSync(join(sourceHome, ...rel.split('/')), 'utf8'), contents[rel], '源文件不能被删除或修改')
  }
  assert.equal(existsSync(join(targetHome, '.migration-backup')), false)
  assert.equal(walkFiles(targetHome).some((p) => p.endsWith('.tmp')), false)
})

test('日志仅在显式 includeLogs 时才会被预览和复制', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetDefault = join(root, 'target-default')
  const targetLogs = join(root, 'target-logs')
  const logs = ['duty.log', 'duty.log.1', 'install.log', 'asr-install.log']
  writeText(sourceHome, 'config.json', 'cfg\n')
  for (const rel of logs) writeText(sourceHome, rel, `log:${rel}\n`)

  const previewDefault = previewMigration({ sourceHome, targetHome: targetDefault })
  assert.deepEqual(previewDefault.files.map((f) => f.path).sort(), ['config.json'])
  const resultDefault = executeMigration({ sourceHome, targetHome: targetDefault, preview: previewDefault, confirmed: true })
  assert.deepEqual(resultDefault.copied, ['config.json'])
  assert.deepEqual(walkFiles(targetDefault), ['config.json'])

  // 未显式允许日志时，手工塞进 preview 的日志条目也要被拒绝
  assert.throws(
    () => executeMigration({
      sourceHome,
      targetHome: targetDefault,
      preview: { files: [{ path: 'duty.log', action: 'copy' }] },
      confirmed: true,
    }),
    /not eligible|invalid|path/i,
  )

  const previewLogs = previewMigration({ sourceHome, targetHome: targetLogs, includeLogs: true })
  assert.deepEqual(previewLogs.files.map((f) => f.path).sort(), ['config.json', ...logs].sort())
  // execute 也显式带 includeLogs 才复制日志
  assert.throws(
    () => executeMigration({ sourceHome, targetHome: targetLogs, preview: previewLogs, confirmed: true }),
    /not eligible|invalid|path/i,
  )
  assert.equal(existsSync(targetLogs), false)

  const resultLogs = executeMigration({ sourceHome, targetHome: targetLogs, preview: previewLogs, confirmed: true, includeLogs: true })
  assert.deepEqual(resultLogs.copied.slice().sort(), ['config.json', ...logs].sort())
  assert.deepEqual(resultLogs.errors, [])
  for (const rel of logs) assert.equal(readFileSync(join(targetLogs, rel), 'utf8'), `log:${rel}\n`)
})

test('目标内容相同则 skip-identical；冲突目标先备份再复制', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', '{"perDay":9}\n')
  writeText(sourceHome, 'seen.md', 'same seen\n')
  writeText(sourceHome, 'duty.md', 'charter\n')
  writeText(targetHome, 'config.json', '{"perDay":2}\n')
  writeText(targetHome, 'seen.md', 'same seen\n')
  writeText(targetHome, 'unrelated.txt', 'leave me\n')

  const preview = previewMigration({ sourceHome, targetHome })
  assert.equal(entryOf(preview, 'config.json').action, 'backup-and-copy')
  assert.equal(entryOf(preview, 'seen.md').action, 'skip-identical')
  assert.equal(entryOf(preview, 'duty.md').action, 'copy')
  const conflictTarget = entryOf(preview, 'config.json').target
  assert.equal(conflictTarget.exists, true)
  assert.deepEqual(Object.keys(conflictTarget).sort(), ['exists', 'size'])
  assert.equal(conflictTarget.size, sizeOfText('{"perDay":2}\n'))
  assert.equal(JSON.stringify(preview).includes(sha256OfText('{"perDay":2}\n')), false)
  assert.equal(JSON.stringify(preview).includes(sha256OfText('{"perDay":9}\n')), false)
  assert.deepEqual(preview.conflicts, [{ path: 'config.json', type: 'different-content' }])
  assert.deepEqual(preview.warnings, [])

  const result = executeMigration({ sourceHome, targetHome, preview, confirmed: true })
  assert.deepEqual(result.copied.slice().sort(), ['config.json', 'duty.md'])
  assert.deepEqual(result.skipped, ['seen.md'])
  assert.equal(result.backedUp.length, 1)
  assert.equal(result.backedUp[0].path, 'config.json')
  assert.match(result.backedUp[0].backupPath, /^\.migration-backup\/[^/]+\/config\.json$/)
  assert.deepEqual(result.errors, [])

  const backupFile = join(targetHome, ...result.backedUp[0].backupPath.split('/'))
  assert.equal(readFileSync(backupFile, 'utf8'), '{"perDay":2}\n')
  assert.equal(readFileSync(join(targetHome, 'config.json'), 'utf8'), '{"perDay":9}\n')
  assert.equal(readFileSync(join(sourceHome, 'config.json'), 'utf8'), '{"perDay":9}\n')
  assert.equal(readFileSync(join(targetHome, 'unrelated.txt'), 'utf8'), 'leave me\n')
  assert.deepEqual(readdirSync(join(targetHome, '.migration-backup')).length, 1)
  assert.equal(walkFiles(targetHome).some((p) => p.endsWith('.tmp')), false)
})

test('重复迁移幂等：第二次全部 skip-identical，不再产生备份', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', 'cfg\n')
  writeText(sourceHome, 'seen.md', 'seen\n')
  writeText(sourceHome, 'out/2026-11-07.md', 'report\n')

  const firstPreview = previewMigration({ sourceHome, targetHome })
  assert.deepEqual(firstPreview.files.map((f) => f.action), ['copy', 'copy', 'copy'])
  const first = executeMigration({ sourceHome, targetHome, preview: firstPreview, confirmed: true })
  assert.deepEqual(first.copied.slice().sort(), ['config.json', 'out/2026-11-07.md', 'seen.md'])
  assert.deepEqual(first.errors, [])

  const secondPreview = previewMigration({ sourceHome, targetHome })
  assert.deepEqual(secondPreview.conflicts, [])
  assert.deepEqual(secondPreview.warnings, [])
  assert.deepEqual(secondPreview.files.map((f) => f.action), ['skip-identical', 'skip-identical', 'skip-identical'])

  const second = executeMigration({ sourceHome, targetHome, preview: secondPreview, confirmed: true })
  assert.deepEqual(second.copied, [])
  assert.deepEqual(second.skipped.slice().sort(), ['config.json', 'out/2026-11-07.md', 'seen.md'])
  assert.deepEqual(second.backedUp, [])
  assert.deepEqual(second.errors, [])

  // 用第一次的旧 preview 再跑一次也应幂等（执行时重新核对当前状态）
  const stale = executeMigration({ sourceHome, targetHome, preview: firstPreview, confirmed: true })
  assert.deepEqual(stale.copied, [])
  assert.deepEqual(stale.skipped.slice().sort(), ['config.json', 'out/2026-11-07.md', 'seen.md'])
  assert.equal(existsSync(join(targetHome, '.migration-backup')), false)
})

test('单文件失败独立记录：其余文件照常复制，不假报整次成功', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', 'cfg\n')
  writeText(sourceHome, 'seen.md', 'seen\n')
  writeText(sourceHome, 'comments.md', 'comments\n')
  writeText(sourceHome, 'out/2026-11-07.md', 'report\n')

  const preview = previewMigration({ sourceHome, targetHome })
  assert.equal(preview.files.length, 4)

  // preview 之后目标位置被目录占用；另一个源文件消失
  mkdirSync(join(targetHome, 'seen.md'), { recursive: true })
  writeText(targetHome, 'seen.md/keep.txt', 'keep\n')
  rmSync(join(sourceHome, 'comments.md'))

  const result = executeMigration({ sourceHome, targetHome, preview, confirmed: true })
  assert.deepEqual(result.copied.slice().sort(), ['config.json', 'out/2026-11-07.md'])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.backedUp, [])
  assert.equal(result.errors.length, 2)
  const errByPath = new Map(result.errors.map((e) => [e.path, e.error]))
  assert.match(errByPath.get('seen.md'), /regular file|EISDIR|ENOTDIR/i)
  assert.match(errByPath.get('comments.md'), /ENOENT|does not exist/i)

  assert.equal(readFileSync(join(targetHome, 'config.json'), 'utf8'), 'cfg\n')
  assert.equal(readFileSync(join(targetHome, 'out/2026-11-07.md'), 'utf8'), 'report\n')
  assert.equal(readFileSync(join(targetHome, 'seen.md/keep.txt'), 'utf8'), 'keep\n')
  assert.equal(existsSync(join(targetHome, 'comments.md')), false)
  assert.equal(walkFiles(targetHome).some((p) => p.endsWith('.tmp')), false)
})

test('冲突目标备份失败时不覆盖目标，其他文件仍独立复制', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', 'new-config\n')
  writeText(sourceHome, 'seen.md', 'new-seen\n')
  writeText(targetHome, 'config.json', 'old-config\n')
  // 让备份目录本身被普通文件占住 ⇒ 备份必然失败
  writeText(targetHome, '.migration-backup', 'blocker\n')

  const preview = previewMigration({ sourceHome, targetHome })
  assert.equal(entryOf(preview, 'config.json').action, 'backup-and-copy')

  const result = executeMigration({ sourceHome, targetHome, preview, confirmed: true })
  assert.deepEqual(result.copied, ['seen.md'])
  assert.deepEqual(result.backedUp, [])
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].path, 'config.json')
  assert.match(result.errors[0].error, /backup/i)

  assert.equal(readFileSync(join(targetHome, 'config.json'), 'utf8'), 'old-config\n')
  assert.equal(readFileSync(join(targetHome, 'seen.md'), 'utf8'), 'new-seen\n')
  assert.equal(readFileSync(join(targetHome, '.migration-backup'), 'utf8'), 'blocker\n')
})

test('未 confirmed === true 时拒绝执行且不写入任何内容', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', 'cfg\n')
  const preview = previewMigration({ sourceHome, targetHome })

  for (const confirmed of [undefined, false, 0, 'true', 1]) {
    assert.throws(
      () => executeMigration({ sourceHome, targetHome, preview, confirmed }),
      /confirm/i,
    )
    assert.equal(existsSync(targetHome), false)
  }
  assert.throws(() => executeMigration({ sourceHome, targetHome, preview }), /confirm/i)
  assert.equal(existsSync(targetHome), false)
  assert.equal(readFileSync(join(sourceHome, 'config.json'), 'utf8'), 'cfg\n')

  // 冲突场景下同样不能备份或覆盖
  writeText(targetHome, 'config.json', 'old\n')
  const conflictPreview = previewMigration({ sourceHome, targetHome })
  assert.equal(entryOf(conflictPreview, 'config.json').action, 'backup-and-copy')
  assert.throws(() => executeMigration({ sourceHome, targetHome, preview: conflictPreview, confirmed: false }), /confirm/i)
  assert.equal(readFileSync(join(targetHome, 'config.json'), 'utf8'), 'old\n')
  assert.equal(existsSync(join(targetHome, '.migration-backup')), false)
})

test('源目录缺失或不是目录时优雅告警/报错，不创建目标目录', (t) => {
  const root = makeRoot(t)
  const missingSource = join(root, 'missing')
  const targetHome = join(root, 'target')

  const preview = previewMigration({ sourceHome: missingSource, targetHome })
  assert.deepEqual(preview.files, [])
  assert.deepEqual(preview.conflicts, [])
  assert.ok(preview.warnings.some((w) => /source home/i.test(w)))
  assert.equal(existsSync(targetHome), false)

  const result = executeMigration({ sourceHome: missingSource, targetHome, preview, confirmed: true })
  assert.deepEqual(result.copied, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.backedUp, [])
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].error, /source home/i)
  assert.equal(existsSync(targetHome), false)

  const fileSource = join(root, 'not-a-dir')
  writeText(root, 'not-a-dir', 'i am a file\n')
  const filePreview = previewMigration({ sourceHome: fileSource, targetHome })
  assert.deepEqual(filePreview.files, [])
  assert.ok(filePreview.warnings.some((w) => /not a directory/i.test(w)))
  const fileResult = executeMigration({ sourceHome: fileSource, targetHome, preview: filePreview, confirmed: true })
  assert.equal(fileResult.errors.length, 1)
  assert.ok(fileResult.errors[0].error)
  assert.equal(existsSync(targetHome), false)
})

test('拒绝路径穿越、绝对路径与非白名单 preview 条目（且不写入任何文件）', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', 'cfg\n')
  const outsider = writeText(root, 'outside.txt', 'outside-secret\n')
  const preview = previewMigration({ sourceHome, targetHome })
  const validEntry = entryOf(preview, 'config.json')

  const badPaths = [
    '../outside.txt',
    '../target/../outside.txt',
    '/etc/passwd',
    'out/../../outside.txt',
    '..\\outside.txt',
    'C:\\Windows\\win.ini',
    'evil.txt',
    'bin/uv',
    'out/not-a-date.md',
    'dm-session.json',
    'config.json\u0000',
  ]
  for (const bad of badPaths) {
    assert.throws(
      () => executeMigration({
        sourceHome,
        targetHome,
        preview: { files: [validEntry, { path: bad, action: 'copy' }] },
        confirmed: true,
      }),
      /not eligible|invalid|path/i,
      `应拒绝路径: ${JSON.stringify(bad)}`,
    )
    assert.equal(existsSync(targetHome), false, '有非法条目时不能先复制合法条目')
    assert.equal(readFileSync(outsider, 'utf8'), 'outside-secret\n')
  }
})

test('符号链接与非常规源条目不会被跟随或迁移', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  mkdirSync(sourceHome, { recursive: true })
  const outsideDir = join(root, 'outside')
  const outsideOut = join(outsideDir, 'out')
  const outsideSecret = writeText(outsideDir, 'secret.txt', 'OUTSIDE-SECRET\n')
  writeText(outsideOut, '2026-11-07.md', 'OUTSIDE-REPORT\n')

  try {
    symlinkSync(outsideSecret, join(sourceHome, 'config.json'), 'file')
    symlinkSync(outsideOut, join(sourceHome, 'out'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err) {
    if (isSymlinkUnsupported(err)) {
      t.skip(`平台不支持创建符号链接：${err.code}`)
      return
    }
    throw err
  }
  // 合法文件名但本身是目录
  writeText(sourceHome, 'comments.md/inner.md', 'not data\n')

  const preview = previewMigration({ sourceHome, targetHome })
  assert.deepEqual(preview.files, [])
  assert.ok(preview.warnings.length >= 3)
  assert.equal(JSON.stringify(preview).includes('OUTSIDE-SECRET'), false)
  assert.equal(JSON.stringify(preview).includes('OUTSIDE-REPORT'), false)

  const clean = executeMigration({ sourceHome, targetHome, preview, confirmed: true })
  assert.deepEqual(clean.copied, [])
  assert.deepEqual(clean.errors, [])

  // 即使把符号链接路径硬塞进 preview，也要在复制阶段拒绝
  const forced = executeMigration({
    sourceHome,
    targetHome,
    preview: { files: [{ path: 'config.json', action: 'copy' }, { path: 'out/2026-11-07.md', action: 'copy' }] },
    confirmed: true,
  })
  assert.deepEqual(forced.copied, [])
  assert.equal(forced.errors.length, 2)
  assert.equal(existsSync(join(targetHome, 'config.json')), false)
  assert.equal(existsSync(join(targetHome, 'out/2026-11-07.md')), false)
  assert.equal(readFileSync(outsideSecret, 'utf8'), 'OUTSIDE-SECRET\n')
  assert.equal(readFileSync(join(outsideOut, '2026-11-07.md'), 'utf8'), 'OUTSIDE-REPORT\n')
})

test('目标文件是符号链接时拒绝覆盖，不写到链接指向的位置', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  writeText(sourceHome, 'config.json', 'new-config\n')
  mkdirSync(targetHome, { recursive: true })
  const outsideTarget = writeText(root, 'target-outside.txt', 'TARGET-OUTSIDE\n')
  try {
    symlinkSync(outsideTarget, join(targetHome, 'config.json'), 'file')
  } catch (err) {
    if (isSymlinkUnsupported(err)) {
      t.skip(`平台不支持创建符号链接：${err.code}`)
      return
    }
    throw err
  }

  const preview = previewMigration({ sourceHome, targetHome })
  assert.deepEqual(preview.files, [])
  assert.ok(preview.warnings.some((w) => /not a regular file|symbolic link/i.test(w)))

  const forced = executeMigration({
    sourceHome,
    targetHome,
    preview: { files: [{ path: 'config.json', action: 'copy' }] },
    confirmed: true,
  })
  assert.deepEqual(forced.copied, [])
  assert.equal(forced.errors.length, 1)
  assert.equal(forced.errors[0].path, 'config.json')
  assert.equal(readFileSync(outsideTarget, 'utf8'), 'TARGET-OUTSIDE\n')
  assert.equal(lstatSync(join(targetHome, 'config.json')).isSymbolicLink(), true)
})

test('返回结果与告警不包含凭证/配置/日志内容', (t) => {
  const root = makeRoot(t)
  const sourceHome = join(root, 'legacy')
  const targetHome = join(root, 'target')
  const credentialText = JSON.stringify({ SESSDATA: 'CRED-SECRET-MARKER', bili_jct: 'BILI-JCT-MARKER' })
  const configText = JSON.stringify({ perDay: 5, apiKey: 'CONFIG-SECRET-MARKER' })
  const logText = 'LOG-SECRET-MARKER\n'
  writeText(sourceHome, 'config.json', configText)
  writeText(sourceHome, 'bili_credential.json', credentialText)
  writeText(sourceHome, 'duty.log', logText)
  const markers = ['CRED-SECRET-MARKER', 'BILI-JCT-MARKER', 'CONFIG-SECRET-MARKER', 'LOG-SECRET-MARKER', 'SESSDATA']

  const preview = previewMigration({ sourceHome, targetHome, includeLogs: true })
  const previewText = JSON.stringify(preview)
  for (const marker of markers) assert.equal(previewText.includes(marker), false, `preview 泄漏了 ${marker}`)

  const cred = entryOf(preview, 'bili_credential.json')
  assert.deepEqual(Object.keys(cred).sort(), ['action', 'path', 'size', 'target'])
  assert.equal('sha256' in cred, false)
  assert.equal(cred.action, 'copy')
  assert.equal(cred.size, sizeOfText(credentialText))
  const credentialHash = sha256OfText(credentialText)
  assert.equal(previewText.includes(credentialHash), false, 'preview 泄漏了内容摘要')
  assert.equal(previewText.includes('sha256'), false)

  // 让凭证复制失败以检查错误信息也不带内容
  mkdirSync(join(targetHome, 'bili_credential.json'), { recursive: true })
  const result = executeMigration({ sourceHome, targetHome, preview, confirmed: true, includeLogs: true })
  const resultText = JSON.stringify(result)
  for (const marker of markers) assert.equal(resultText.includes(marker), false, `execute 结果泄漏了 ${marker}`)
  assert.equal(resultText.includes(credentialHash), false, 'execute 结果泄漏了内容摘要')
  assert.equal(resultText.includes('sha256'), false)

  assert.ok(result.copied.includes('config.json'))
  assert.ok(result.copied.includes('duty.log'))
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].path, 'bili_credential.json')
  assert.equal(readFileSync(join(targetHome, 'config.json'), 'utf8'), configText)
  assert.equal(existsSync(join(targetHome, 'duty.log')), true)
})
