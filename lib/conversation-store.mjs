/**
 * lib/conversation-store.mjs —— 按主人隔离的有限私信对话上下文
 * ============================================================================
 * 固定布局：
 *   <appHome>/conversations/<owner-key>.json
 *
 * 设计约束：
 *   · sessionKey 是主人 UID 的稳定哈希（ownerSessionKey(uid)），不是路径、
 *     也不是模型可选的原始 UID；写盘前严格校验 64 位小写十六进制。
 *   · 每个主人的对话单独一个文件，与任务 JSON 和普通日志分开存放。
 *   · 只保留最新 maxMessages（默认 20）条消息，按时间从旧到新追加，超出时裁掉最旧的。
 *   · 写入先写同目录临时文件再 rename，进程中断不会留下半截 JSON。
 *   · 文件不存在、损坏或结构非法时 get 返回空对话（不抛错）；appendTurn 会把
 *     损坏记录当作空对话重建；clear 只删除该主人的文件并返回之前是否存在。
 *   · 路径逃逸（词法越界或符号链接指向 appHome 之外）一律抛错并拒绝读写。
 *   · 不读取、不导入任何旧 DSH 会话 transcript；新项目的私信上下文从空开始。
 * ============================================================================
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'

export const CONVERSATION_MAX_MESSAGES = 20

const SESSION_KEY_RE = /^[a-f0-9]{64}$/
const UID_TEXT_RE = /^[1-9][0-9]{0,15}$/

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function describe(value) {
  try {
    return typeof value === 'string' ? JSON.stringify(value) : String(value)
  } catch {
    return '<unprintable>'
  }
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function assertAppHome(appHome) {
  if (typeof appHome !== 'string' || appHome.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  if (appHome.includes('\0')) throw new TypeError('appHome contains an invalid character')
  return path.resolve(appHome)
}

/** 把主人 UID 归一化为正的安全整数；其他输入抛 TypeError。 */
export function normalizeOwnerUid(ownerUid) {
  let num
  if (typeof ownerUid === 'number') {
    num = ownerUid
  } else if (typeof ownerUid === 'string') {
    const text = ownerUid.trim()
    if (!UID_TEXT_RE.test(text)) throw new TypeError(`invalid ownerUid: ${describe(ownerUid)}`)
    num = Number(text)
  } else {
    throw new TypeError(`invalid ownerUid: ${describe(ownerUid)}`)
  }
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new TypeError(`invalid ownerUid: ${describe(ownerUid)}`)
  }
  return num
}

/**
 * 主人 UID -> 稳定的会话键（sha256 十六进制）。
 * 用前缀做域分隔；输出是 64 位小写十六进制，不泄露原始 UID。
 */
export function ownerSessionKey(ownerUid) {
  const uid = normalizeOwnerUid(ownerUid)
  return createHash('sha256').update(`bili-dm-owner:${uid}`).digest('hex')
}

function validateSessionKey(sessionKey) {
  if (typeof sessionKey !== 'string' || !SESSION_KEY_RE.test(sessionKey)) {
    throw new TypeError(`invalid session key: ${describe(sessionKey)}`)
  }
  return sessionKey
}

function validateMessageText(name, value) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  if (value.trim() === '') throw new TypeError(`${name} must not be empty`)
  return value
}

function emptyConversation() {
  return { messages: [], updatedAt: null }
}

function cloneMessages(messages) {
  return messages.map((message) => ({ role: message.role, content: message.content }))
}

/** 校验磁盘记录；结构非法返回 null。 */
function parseRecord(raw) {
  if (!isPlainObject(raw)) return null
  if (!Array.isArray(raw.messages)) return null
  const messages = []
  for (const item of raw.messages) {
    if (!isPlainObject(item)) return null
    if (item.role !== 'user' && item.role !== 'assistant') return null
    if (typeof item.content !== 'string' || item.content.trim() === '') return null
    messages.push({ role: item.role, content: item.content })
  }
  let updatedAt = null
  if (raw.updatedAt !== undefined && raw.updatedAt !== null) {
    if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) return null
    updatedAt = raw.updatedAt
  }
  return { messages, updatedAt }
}

/**
 * @param {object} options
 * @param {string} options.appHome 应用家目录（数据写在 <appHome>/conversations/）
 * @param {number} [options.maxMessages] 每个会话最多保留的消息条数（默认 20）
 * @param {() => Date|number|string} [options.clock] 可注入时钟，默认 Date.now
 */
export function createConversationStore({
  appHome,
  memoryDir,
  maxMessages = CONVERSATION_MAX_MESSAGES,
  clock = Date.now,
} = {}) {
  const home = assertAppHome(appHome)
  let memoryRoot = path.join(home, 'memory')
  if (memoryDir !== undefined && memoryDir !== null && memoryDir !== '') {
    if (typeof memoryDir !== 'string') throw new TypeError('memoryDir must be a string')
    memoryRoot = path.resolve(memoryDir)
    if (memoryRoot !== home && !isWithin(home, memoryRoot)) throw new Error('memoryDir must be inside appHome')
  }
  if (!Number.isInteger(maxMessages) || maxMessages < 1) {
    throw new TypeError('maxMessages must be a positive integer')
  }
  if (
    typeof clock !== 'function'
    && !(clock instanceof Date)
    && typeof clock !== 'number'
    && typeof clock !== 'string'
  ) {
    throw new TypeError('clock must be a function, Date, number, or ISO string')
  }

  function nowIso() {
    const raw = typeof clock === 'function' ? clock() : clock
    let ms
    if (raw instanceof Date) ms = raw.getTime()
    else if (typeof raw === 'number') ms = raw
    else if (typeof raw === 'string') ms = Date.parse(raw)
    else ms = Number.NaN
    if (!Number.isFinite(ms)) throw new Error('clock returned an invalid date')
    try {
      return new Date(ms).toISOString()
    } catch {
      throw new Error('clock returned an invalid date')
    }
  }

  function targetPath(...segments) {
    const file = path.resolve(memoryRoot, 'conversations', ...segments)
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    return file
  }

  const conversationsDir = targetPath()

  /** 路径逃逸防护（纵深防御）：词法在 appHome 内，且相对路径上的符号链接不指向外面。 */
  function ensureNoEscape(file) {
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    if (!existsSync(home)) return
    let rootReal
    try { rootReal = realpathSync(home) } catch { return }
    const segments = path.relative(home, file).split(path.sep).filter(Boolean)
    let cur = home
    for (const segment of segments) {
      cur = path.join(cur, segment)
      let stat
      try {
        stat = lstatSync(cur)
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') break
        throw err
      }
      if (stat.isSymbolicLink()) {
        let real
        try { real = realpathSync(cur) } catch { throw new Error('path escapes appHome') }
        if (!isWithin(rootReal, real)) throw new Error('path escapes appHome')
      }
    }
  }

  ensureNoEscape(conversationsDir)
  mkdirSync(conversationsDir, { recursive: true, mode: 0o700 })
  ensureNoEscape(conversationsDir)

  function conversationPath(sessionKey) {
    const key = validateSessionKey(sessionKey)
    const file = targetPath(`${key}.json`)
    ensureNoEscape(file)
    return file
  }

  function writeFileAtomic(file, content) {
    ensureNoEscape(file)
    mkdirSync(path.dirname(file), { recursive: true })
    ensureNoEscape(file)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let renamed = false
    try {
      writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      renamed = true
    } finally {
      if (!renamed) {
        try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原错误 */ }
      }
    }
  }

  function readConversation(sessionKey) {
    const file = conversationPath(sessionKey)
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      // 不存在、不可读或不是普通文件：按空对话处理（损坏/异常记录仍由 appendTurn 重建）。
      return emptyConversation()
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      return emptyConversation()
    }
    const parsed = parseRecord(raw)
    if (!parsed) return emptyConversation()
    const bounded = parsed.messages.length > maxMessages
      ? parsed.messages.slice(-maxMessages)
      : parsed.messages
    return { messages: cloneMessages(bounded), updatedAt: parsed.updatedAt }
  }

  function get(sessionKey) {
    return readConversation(sessionKey)
  }

  function appendTurn(sessionKey, userText, assistantText) {
    const file = conversationPath(sessionKey)
    const user = validateMessageText('userText', userText)
    const assistant = validateMessageText('assistantText', assistantText)
    const current = readConversation(sessionKey)
    const updatedAt = nowIso()
    const messages = [
      ...current.messages,
      { role: 'user', content: user },
      { role: 'assistant', content: assistant },
    ].slice(-maxMessages)
    const record = { version: 1, messages, updatedAt }
    writeFileAtomic(file, JSON.stringify(record, null, 2) + '\n')
    return { messages: cloneMessages(messages), updatedAt }
  }

  function clear(sessionKey) {
    const file = conversationPath(sessionKey)
    let stat
    try {
      stat = lstatSync(file)
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false
      throw err
    }
    if (stat.isDirectory()) throw new Error('conversation path is not a file')
    try {
      unlinkSync(file)
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return false
      throw err
    }
  }

  return Object.freeze({ get, appendTurn, clear })
}

export default createConversationStore
