import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPersonaSource } from '../lib/persona-source.mjs'

function fakeFs(files = {}, directories = []) {
  const reads = []
  return {
    reads,
    statSync(file) {
      if (directories.includes(file)) return { isDirectory: () => true }
      if (Object.hasOwn(files, file)) return { isDirectory: () => false }
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
    readFileSync(file, encoding) {
      reads.push([file, encoding])
      if (Object.hasOwn(files, file)) return files[file]
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
  }
}

test('empty persona does not read CWD or guess a workspace', () => {
  const fsImpl = fakeFs({ '/cwd/AGENTS.md': 'wrong context' })
  assert.deepEqual(loadPersonaSource({ value: '', homeDir: '/home/user', fsImpl }), { text: '', source: 'empty' })
  assert.deepEqual(fsImpl.reads, [])
})

test('multiline persona input is literal even when it begins with a path', () => {
  const fsImpl = fakeFs()
  const value = '/tmp/persona.md\nUse this literally'
  assert.deepEqual(loadPersonaSource({ value, homeDir: '/home/user', fsImpl }), { text: value, source: 'literal' })
  assert.deepEqual(fsImpl.reads, [])
})

test('loads an explicitly configured POSIX file and reports source separately', () => {
  const fsImpl = fakeFs({ '/opt/persona.md': 'Be concise' })
  assert.deepEqual(loadPersonaSource({ value: '/opt/persona.md', homeDir: '/home/user', fsImpl }), {
    text: 'Be concise', source: '/opt/persona.md',
  })
})

test('loads explicit Windows drive and UNC file paths without CWD lookup', () => {
  const fsImpl = fakeFs({ 'C:\\Users\\u\\persona.md': 'Windows persona', '\\\\server\\share\\persona.md': 'UNC persona' })
  assert.equal(loadPersonaSource({ value: 'C:\\Users\\u\\persona.md', homeDir: 'C:\\Users\\u', fsImpl }).text, 'Windows persona')
  assert.equal(loadPersonaSource({ value: '\\\\server\\share\\persona.md', homeDir: 'C:\\Users\\u', fsImpl }).text, 'UNC persona')
  assert.deepEqual(fsImpl.reads.map(([file]) => file), ['C:\\Users\\u\\persona.md', '\\\\server\\share\\persona.md'])
})

test('expands ~/ and resolves an explicit directory only to AGENTS.md', () => {
  const fsImpl = fakeFs({ '/home/user/rules/AGENTS.md': 'Use this persona' }, ['/home/user/rules'])
  const result = loadPersonaSource({ value: '~/rules', homeDir: '/home/user', fsImpl })
  assert.deepEqual(result, { text: 'Use this persona', source: '/home/user/rules/AGENTS.md' })
})

test('missing explicit path yields no persona and does not expose a guessed file', () => {
  const fsImpl = fakeFs()
  assert.deepEqual(loadPersonaSource({ value: '/missing/persona.md', homeDir: '/home/user', fsImpl }), { text: '', source: 'missing' })
  assert.deepEqual(fsImpl.reads, [])
})

test('caps persona content at 40000 characters before composition', () => {
  const fsImpl = fakeFs({ '/long.txt': 'x'.repeat(40001) })
  const result = loadPersonaSource({ value: '/long.txt', homeDir: '/home/user', fsImpl })
  assert.equal(result.text.length, 40000)
  assert.equal(result.source, '/long.txt')
})
