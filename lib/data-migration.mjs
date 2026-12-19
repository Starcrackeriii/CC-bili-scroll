/**
 * lib/data-migration.mjs —— 旧 DSH 插件家目录的安全迁移
 * ============================================================================
 * 从旧 `$DSH_HOME/bili-duty/` 迁移到独立版家目录（这两个路径由调用方给出）。
 *
 * 规矩：
 *   1. 只有固定白名单里的已知数据才可迁移（配置、凭证、章程、判重、报告、归档、
 *      相关状态与私信去重/配额）；运行脚本、虚拟环境、缓存、锁、DSH 会话指针不迁。
 *      日志仅在显式传入 `includeLogs: true` 时才可选。
 *      旧昵称→UID 缓存（uid-cache.json）不再迁移：独立版不读取它，用户需显式配置数字
 *      dmUid/dmOwnerUid（可通过 bili_whoami 获取）。
 *   2. 预览只读：不建目录、不写文件；返回相对路径、动作与大小，
 *      绝不携带文件内容或由内容派生的摘要（sha256 只在内部用于判断是否相同）。
 *   3. 执行必须 `confirmed === true`；先备份冲突目标到
 *      `<targetHome>/.migration-backup/<时间戳>-<随机>/<相对路径>`，再复制；
 *      每个文件用同目录临时文件 + rename 原子落盘；单文件失败独立记入 errors。
 *   4. 永远不删除/移动源文件；目标相同则 skip-identical（重复执行幂等）。
 *   5. 拒绝路径穿越、绝对路径、白名单外路径，以及指向家目录之外的符号链接。
 * ============================================================================
 */
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'

const BACKUP_DIR_NAME = '.migration-backup'

/** 旧插件家目录里已知的用户数据文件（相对路径，固定白名单）。 */
const DATA_FILES = [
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
]

/** 运行日志：只有调用方显式选择（includeLogs: true）时才迁移。 */
const LOG_FILES = ['duty.log', 'duty.log.1', 'install.log', 'asr-install.log']

const MONTH_RE = '(0[1-9]|1[0-2])'
const DAY_RE = '(0[1-9]|[12][0-9]|3[01])'

/**
 * 报告/归档目录：只接受旧插件实际生成的固定文件名格式，且只看一层，
 * 绝不递归复制目录里的任意内容。
 */
const DIRECTORY_GROUPS = [
  { dir: 'out', test: (name) => new RegExp(`^\\d{4}-${MONTH_RE}-${DAY_RE}\\.md$`).test(name) },
  { dir: 'digest', test: (name) => new RegExp(`^\\d{4}-${MONTH_RE}\\.md$`).test(name) },
  { dir: 'seen', test: (name) => new RegExp(`^\\d{4}-${MONTH_RE}\\.md$`).test(name) },
  { dir: 'reports', test: (name) => new RegExp(`^BV[0-9A-Za-z]{1,32}-\\d{4}-${MONTH_RE}-${DAY_RE}\\.md$`).test(name) },
]

const DATA_FILE_SET = new Set(DATA_FILES)
const LOG_FILE_SET = new Set(LOG_FILES)
const ACTIONS = new Set(['copy', 'skip-identical', 'backup-and-copy'])

function resolveHome(name, value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string`)
  }
  if (value.includes('\0')) throw new TypeError(`${name} contains an invalid character`)
  return path.resolve(value)
}

/** 只接受安全的相对路径：非空、无绝对路径、无反斜杠、无 `.`/`..` 段、最多两级。 */
function assertRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('invalid migration path')
  }
  if (value.includes('\0') || value.includes('\\')) {
    throw new Error('invalid migration path')
  }
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error('invalid migration path')
  }
  const segments = value.split('/')
  if (segments.length > 2 || segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error('invalid migration path')
  }
  return value
}

function isAllowedPath(rel, includeLogs) {
  if (DATA_FILE_SET.has(rel)) return true
  if (includeLogs && LOG_FILE_SET.has(rel)) return true
  if (rel.includes('/')) {
    const [dir, name] = rel.split('/')
    const group = DIRECTORY_GROUPS.find((g) => g.dir === dir)
    if (group && group.test(name)) return true
  }
  return false
}

function validateAllowedPath(rel, includeLogs) {
  assertRelativePath(rel)
  if (!isAllowedPath(rel, includeLogs)) {
    throw new Error(`path is not eligible for migration: ${rel}`)
  }
  return rel
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function lstatMaybe(file) {
  try {
    return lstatSync(file)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null
    throw err
  }
}

/** 检查相对路径的祖先目录（不含最后一段文件本身）是否为符号链接或非目录。 */
function ancestorProblem(root, rel) {
  const segments = rel.split('/')
  let cur = root
  for (let i = 0; i < segments.length - 1; i++) {
    cur = path.join(cur, segments[i])
    let st
    try {
      st = lstatSync(cur)
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null
      throw err
    }
    if (st.isSymbolicLink()) return 'symbolic link'
    if (!st.isDirectory()) return 'not a directory'
  }
  return null
}

function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function errorLabel(err) {
  if (err && typeof err.code === 'string' && err.code) return err.code
  if (err && typeof err.message === 'string' && err.message) return err.message
  return 'unknown error'
}

/** 同目录临时文件 + rename；目标目录必须落在 targetHome 内。 */
function copyFileAtomic(sourceFile, destFile, root) {
  const dir = path.dirname(destFile)
  mkdirSync(dir, { recursive: true })
  if (root) {
    if (!isWithin(realpathSync(root), realpathSync(dir))) {
      throw new Error('target directory escapes target home')
    }
  }
  const tmp = `${destFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    copyFileSync(sourceFile, tmp)
    renameSync(tmp, destFile)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* 清理临时文件失败不掩盖原错误 */ }
    throw err
  }
}

/**
 * 只读预览：列出白名单内存在的源文件、动作与元数据（路径/动作/大小）。
 * 不创建任何目录或文件，也不返回任何文件内容或内容摘要。
 */
export function previewMigration({ sourceHome, targetHome, includeLogs = false } = {}) {
  const srcRoot = resolveHome('sourceHome', sourceHome)
  const dstRoot = resolveHome('targetHome', targetHome)
  const files = []
  const conflicts = []
  const warnings = []

  let srcRootStat
  try {
    srcRootStat = statSync(srcRoot)
  } catch (err) {
    warnings.push(err?.code === 'ENOENT' ? 'source home does not exist' : `cannot inspect source home: ${errorLabel(err)}`)
    return { files, conflicts, warnings }
  }
  if (!srcRootStat.isDirectory()) {
    warnings.push('source home is not a directory')
    return { files, conflicts, warnings }
  }

  try {
    const dstStat = statSync(dstRoot)
    if (!dstStat.isDirectory()) {
      warnings.push('target home is not a directory')
      return { files, conflicts, warnings }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') warnings.push(`cannot inspect target home: ${errorLabel(err)}`)
  }

  const candidates = []
  for (const rel of DATA_FILES) candidates.push(rel)
  if (includeLogs) for (const rel of LOG_FILES) candidates.push(rel)

  for (const group of DIRECTORY_GROUPS) {
    const dir = path.join(srcRoot, group.dir)
    let dirStat
    try {
      dirStat = lstatSync(dir)
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') continue
      warnings.push(`cannot inspect source directory ${group.dir}: ${errorLabel(err)}`)
      continue
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      warnings.push(`source path is not a regular directory: ${group.dir}`)
      continue
    }
    let names
    try {
      names = readdirSync(dir)
    } catch (err) {
      warnings.push(`cannot read source directory ${group.dir}: ${errorLabel(err)}`)
      continue
    }
    for (const name of names.sort()) {
      if (group.test(name)) candidates.push(`${group.dir}/${name}`)
    }
  }

  for (const rel of candidates) {
    const srcFull = path.join(srcRoot, ...rel.split('/'))
    const dstFull = path.join(dstRoot, ...rel.split('/'))
    if (!isWithin(srcRoot, srcFull) || !isWithin(dstRoot, dstFull)) {
      warnings.push(`path escapes home directory: ${rel}`)
      continue
    }

    let srcLstat
    try {
      const problem = ancestorProblem(srcRoot, rel)
      if (problem) {
        warnings.push(`source path contains a ${problem}: ${rel}`)
        continue
      }
      srcLstat = lstatMaybe(srcFull)
    } catch (err) {
      warnings.push(`cannot inspect source entry ${rel}: ${errorLabel(err)}`)
      continue
    }
    if (!srcLstat) continue
    if (srcLstat.isSymbolicLink()) {
      warnings.push(`source entry is a symbolic link: ${rel}`)
      continue
    }
    if (!srcLstat.isFile()) {
      warnings.push(`source entry is not a regular file: ${rel}`)
      continue
    }

    let srcHash
    try {
      srcHash = hashFile(srcFull)
    } catch (err) {
      warnings.push(`cannot read source entry ${rel}: ${errorLabel(err)}`)
      continue
    }

    let targetMeta = { exists: false }
    let action = 'copy'
    try {
      const dstProblem = ancestorProblem(dstRoot, rel)
      if (dstProblem) {
        warnings.push(`target path contains a ${dstProblem}: ${rel}`)
        continue
      }
      const dstLstat = lstatMaybe(dstFull)
      if (dstLstat) {
        if (dstLstat.isSymbolicLink()) {
          warnings.push(`target entry is a symbolic link: ${rel}`)
          continue
        }
        if (!dstLstat.isFile()) {
          warnings.push(`target entry is not a regular file: ${rel}`)
          continue
        }
        const dstHash = hashFile(dstFull)
        targetMeta = { exists: true, size: dstLstat.size }
        if (dstLstat.size === srcLstat.size && dstHash === srcHash) {
          action = 'skip-identical'
        } else {
          action = 'backup-and-copy'
          conflicts.push({ path: rel, type: 'different-content' })
        }
      }
    } catch (err) {
      warnings.push(`cannot inspect target entry ${rel}: ${errorLabel(err)}`)
      continue
    }

    files.push({ path: rel, action, size: srcLstat.size, target: targetMeta })
  }

  return { files, conflicts, warnings }
}

/**
 * 执行已确认的迁移：只处理 preview 中列出且仍在白名单内的路径，
 * 并在执行时重新核对源/目标当前状态（不盲信旧 preview）。
 * 返回 { copied, skipped, backedUp, errors }；单文件失败不影响其他文件。
 */
export function executeMigration({ sourceHome, targetHome, preview, confirmed, includeLogs = false } = {}) {
  if (confirmed !== true) {
    throw new Error('migration must be confirmed before execution')
  }
  const srcRoot = resolveHome('sourceHome', sourceHome)
  const dstRoot = resolveHome('targetHome', targetHome)
  if (!preview || !Array.isArray(preview.files)) {
    throw new TypeError('preview with a files array is required')
  }

  // 先校验全部 preview 条目，任何非法路径都在写盘前整体拒绝。
  const entries = []
  const seenPaths = new Set()
  for (const entry of preview.files) {
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') {
      throw new TypeError('invalid preview entry')
    }
    if (!ACTIONS.has(entry.action)) {
      throw new Error(`invalid migration action: ${String(entry.action)}`)
    }
    const rel = validateAllowedPath(entry.path, includeLogs)
    if (seenPaths.has(rel)) continue
    seenPaths.add(rel)
    entries.push(rel)
  }

  const result = { copied: [], skipped: [], backedUp: [], errors: [] }

  let srcRootStat
  try {
    srcRootStat = statSync(srcRoot)
  } catch (err) {
    const missing = err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
    result.errors.push({
      path: '.',
      error: missing ? 'source home does not exist' : `cannot inspect source home: ${errorLabel(err)}`,
    })
    return result
  }
  if (!srcRootStat.isDirectory()) {
    result.errors.push({ path: '.', error: 'source home is not a directory' })
    return result
  }
  let realSrcRoot
  try {
    realSrcRoot = realpathSync(srcRoot)
  } catch (err) {
    result.errors.push({ path: '.', error: `cannot resolve source home: ${errorLabel(err)}` })
    return result
  }

  try {
    const dstStat = statSync(dstRoot)
    if (!dstStat.isDirectory()) {
      result.errors.push({ path: '.', error: 'target home is not a directory' })
      return result
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      result.errors.push({ path: '.', error: `cannot inspect target home: ${errorLabel(err)}` })
      return result
    }
  }

  let backupRunDir = null
  const ensureBackupRunDir = () => {
    if (backupRunDir) return backupRunDir
    const base = path.join(dstRoot, BACKUP_DIR_NAME)
    let baseStat = null
    try {
      baseStat = lstatSync(base)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    if (baseStat) {
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
        throw new Error('backup directory is not a directory')
      }
    } else {
      mkdirSync(base, { recursive: true })
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dir = path.join(base, `${stamp}-${randomBytes(4).toString('hex')}`)
    mkdirSync(dir, { recursive: false })
    backupRunDir = dir
    return dir
  }

  for (const rel of entries) {
    const srcFull = path.join(srcRoot, ...rel.split('/'))
    const dstFull = path.join(dstRoot, ...rel.split('/'))
    if (!isWithin(srcRoot, srcFull) || !isWithin(dstRoot, dstFull)) {
      result.errors.push({ path: rel, error: 'path escapes home directory' })
      continue
    }

    try {
      const srcProblem = ancestorProblem(srcRoot, rel)
      if (srcProblem) {
        result.errors.push({ path: rel, error: `source path contains a ${srcProblem}` })
        continue
      }
      let srcLstat
      try {
        srcLstat = lstatSync(srcFull)
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          result.errors.push({ path: rel, error: 'source file does not exist (ENOENT)' })
        } else {
          result.errors.push({ path: rel, error: `cannot inspect source file: ${errorLabel(err)}` })
        }
        continue
      }
      if (srcLstat.isSymbolicLink()) {
        result.errors.push({ path: rel, error: 'source file is a symbolic link' })
        continue
      }
      if (!srcLstat.isFile()) {
        result.errors.push({ path: rel, error: 'source entry is not a regular file' })
        continue
      }
      let realSrc
      try {
        realSrc = realpathSync(srcFull)
      } catch (err) {
        result.errors.push({ path: rel, error: `cannot resolve source file: ${errorLabel(err)}` })
        continue
      }
      if (!isWithin(realSrcRoot, realSrc)) {
        result.errors.push({ path: rel, error: 'source path escapes source home' })
        continue
      }
      let srcHash
      try {
        srcHash = hashFile(srcFull)
      } catch (err) {
        result.errors.push({ path: rel, error: `cannot read source file: ${errorLabel(err)}` })
        continue
      }

      const dstProblem = ancestorProblem(dstRoot, rel)
      if (dstProblem) {
        result.errors.push({ path: rel, error: `target path contains a ${dstProblem}` })
        continue
      }
      let dstLstat
      try {
        dstLstat = lstatMaybe(dstFull)
      } catch (err) {
        result.errors.push({ path: rel, error: `cannot inspect target file: ${errorLabel(err)}` })
        continue
      }
      let targetExists = false
      if (dstLstat) {
        if (dstLstat.isSymbolicLink()) {
          result.errors.push({ path: rel, error: 'target file is a symbolic link' })
          continue
        }
        if (!dstLstat.isFile()) {
          result.errors.push({ path: rel, error: 'target file is not a regular file' })
          continue
        }
        targetExists = true
      }

      let needBackup = false
      if (targetExists) {
        let dstHash
        try {
          dstHash = hashFile(dstFull)
        } catch (err) {
          result.errors.push({ path: rel, error: `cannot read target file: ${errorLabel(err)}` })
          continue
        }
        if (dstLstat.size === srcLstat.size && dstHash === srcHash) {
          result.skipped.push(rel)
          continue
        }
        needBackup = true
      }

      if (needBackup) {
        let backupDest
        try {
          const runDir = ensureBackupRunDir()
          backupDest = path.join(runDir, ...rel.split('/'))
          if (!isWithin(runDir, backupDest)) throw new Error('backup path escapes backup directory')
          copyFileAtomic(dstFull, backupDest, dstRoot)
        } catch (err) {
          result.errors.push({ path: rel, error: `backup failed: ${errorLabel(err)}` })
          continue
        }
        result.backedUp.push({
          path: rel,
          backupPath: path.relative(dstRoot, backupDest).split(path.sep).join('/'),
        })
      }

      try {
        copyFileAtomic(srcFull, dstFull, dstRoot)
      } catch (err) {
        result.errors.push({ path: rel, error: `copy failed: ${errorLabel(err)}` })
        continue
      }
      result.copied.push(rel)
    } catch (err) {
      result.errors.push({ path: rel, error: errorLabel(err) })
    }
  }

  return result
}
