import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appendVerifyToReport } from '../lib/verify.mjs'
import { dayKey } from '../lib/state.mjs'

test('appendVerifyToReport replaces only the verify section and keeps later round content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-verify-report-'))
  try {
    mkdirSync(join(dir, 'memory', 'evidence', 'out'), { recursive: true })
    const file = join(dir, 'memory', 'evidence', 'out', `${dayKey()}.md`)
    writeFileSync(file, [
      '# 刷B站日报',
      '',
      '## 评论复核（旧说明）',
      '',
      '- 旧结果',
      '',
      '### BV1aaaaaaaaa',
      '第二轮正文必须保住',
      '',
    ].join('\n'), 'utf8')
    const out = appendVerifyToReport(dir, '## 评论复核（宿主自动跑的，不是那一轮自己说的）\n\n- 新结果')
    assert.equal(out, file)
    const text = readFileSync(file, 'utf8')
    assert.match(text, /新结果/)
    assert.doesNotMatch(text, /旧结果/)
    assert.match(text, /### BV1aaaaaaaaa\n第二轮正文必须保住/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
