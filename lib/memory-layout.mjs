/**
 * lib/memory-layout.mjs —— 统一记忆目录布局（源码默认；为记忆系统开发做铺垫）
 * ============================================================================
 * 记忆根默认是 <appHome>/memory/（可用 BILI_MEMORY_DIR 覆盖，但必须仍在 appHome 内）：
 *
 *   <appHome>/memory/
 *     persona/                 # 确定性规则 / 人设（不自动改写）
 *       duty.md, duty.md.new, charter.sha256
 *     evidence/                # 既有运营台账 / 原始证据源（现有逻辑继续写入）
 *       seen.md, comments.md, out/YYYY-MM-DD.md, digest/YYYY-MM.md, reports/*.md
 *     INDEX.md, MEMORY.md      # 记忆系统预留（后续阶段生成）
 *     core/ user/ episodic/ semantic/ procedural/ candidates/ index/ log/ exports/
 *                              # 记忆系统分层目录（见 docs/superpowers/specs 记忆系统设计）
 *
 * 兼容旧布局：daemon 启动时把旧根目录（appHome 根 / 旧 BILI_MEMORY_DIR 扁平布局）里的
 * 记忆文件迁移到新子目录；目标已存在时不覆盖、不删除源文件。
 * ============================================================================
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
} from 'node:fs'
import path from 'node:path'

export const MEMORY_SUBDIRS = Object.freeze([
  'persona',
  'evidence',
  'evidence/out',
  'evidence/digest',
  'evidence/reports',
  'conversations',
  'ledger',
  'tasks',
  // 记忆系统预留目录（暂不写入，为后续分层记忆开发准备）
  'core',
  'user',
  'episodic',
  'semantic',
  'procedural',
  'candidates',
  'index',
  'log',
  'exports',
])

const PERSONA_FILES = ['duty.md', 'duty.md.new', 'charter.sha256']
const EVIDENCE_FILES = ['seen.md', 'comments.md']
const EVIDENCE_DIRS = ['out', 'digest', 'reports']
const LEDGER_FILES = ['verify-state.json', 'dm-deliveries.jsonl']

export function defaultMemoryDir(appHome) {
  return path.join(appHome, 'memory')
}

export function evidenceDirOf(memoryDir) {
  return path.join(memoryDir, 'evidence')
}

export function personaDirOf(memoryDir) {
  return path.join(memoryDir, 'persona')
}

/** 确保统一记忆目录骨架存在（权限 0700）。 */
export function ensureMemoryLayout(memoryDir) {
  for (const sub of MEMORY_SUBDIRS) {
    try {
      mkdirSync(path.join(memoryDir, sub), { recursive: true, mode: 0o700 })
    } catch { /* 目录创建失败留给后续写入报错 */ }
  }
}

function moveFileNoOverwrite(from, to) {
  if (!existsSync(from)) return false
  try {
    if (!statSync(from).isFile()) return false
  } catch { return false }
  if (existsSync(to)) return false
  try {
    mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
    try {
      renameSync(from, to)
    } catch {
      // 跨设备等 rename 失败时退回复制（保留源文件）
      copyFileSync(from, to)
    }
    return true
  } catch {
    return false
  }
}

function moveDirFilesNoOverwrite(fromDir, toDir) {
  let moved = 0
  let entries
  try {
    if (!existsSync(fromDir) || !statSync(fromDir).isDirectory()) return 0
    entries = readdirSync(fromDir, { withFileTypes: true })
  } catch { return 0 }
  for (const ent of entries) {
    if (!ent.isFile()) continue
    if (moveFileNoOverwrite(path.join(fromDir, ent.name), path.join(toDir, ent.name))) moved++
  }
  // 源目录清空后移除；非空（有冲突/子目录）则保留
  try {
    if (moved > 0 && readdirSync(fromDir).length === 0) rmdirSync(fromDir)
  } catch { /* 保留即可 */ }
  return moved
}

/**
 * 把旧布局里的记忆文件迁移到统一子目录：
 *   - appHome 根目录（旧源码布局）
 *   - memoryDir 根目录（上一版 BILI_MEMORY_DIR 扁平布局）
 * 不覆盖目标、不删除冲突源文件。返回迁移计数。
 */
export function migrateLegacyMemoryLayout({ home, memoryDir, log = () => {} }) {
  if (!home || !memoryDir) return { files: 0, dirs: 0 }
  let files = 0
  let dirs = 0
  const personas = path.join(memoryDir, 'persona')
  const evidence = path.join(memoryDir, 'evidence')
  const conversations = path.join(memoryDir, 'conversations')
  const ledger = path.join(memoryDir, 'ledger')
  const tasks = path.join(memoryDir, 'tasks')
  const legacyRoots = new Set([home, memoryDir])

  for (const root of legacyRoots) {
    for (const name of PERSONA_FILES) {
      const from = path.join(root, name)
      const to = path.join(personas, name)
      if (from === to) continue
      if (moveFileNoOverwrite(from, to)) files++
    }
    for (const name of EVIDENCE_FILES) {
      const from = path.join(root, name)
      const to = path.join(evidence, name)
      if (from === to) continue
      if (moveFileNoOverwrite(from, to)) files++
    }
    for (const name of LEDGER_FILES) {
      const from = path.join(root, name)
      const to = path.join(ledger, name)
      if (from === to) continue
      if (moveFileNoOverwrite(from, to)) files++
    }
    for (const name of EVIDENCE_DIRS) {
      const from = path.join(root, name)
      const to = path.join(evidence, name)
      if (from === to) continue
      const moved = moveDirFilesNoOverwrite(from, to)
      if (moved > 0) { dirs++ }
      files += moved
    }
    for (const [name, target] of [['conversations', conversations], ['tasks', tasks]]) {
      const from = path.join(root, name)
      if (from === target) continue
      const moved = moveDirFilesNoOverwrite(from, target)
      if (moved > 0) { dirs++ }
      files += moved
    }
  }
  // 旧运行态 state/state.json → memory/ledger/state.json（state/service.lock 仍在原处）
  {
    const from = path.join(home, 'state', 'state.json')
    const to = path.join(ledger, 'state.json')
    if (from !== to && moveFileNoOverwrite(from, to)) files++
  }
  if (files > 0 || dirs > 0) {
    log(`已把旧记忆布局迁移到统一 memory 目录（文件 ${files} 个 / 目录 ${dirs} 个）`)
  }
  return { files, dirs }
}
