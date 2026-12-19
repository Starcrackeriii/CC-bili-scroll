/**
 * lib/persona-source.mjs —— 显式人设来源加载（只由宿主机代码读取）
 * ============================================================================
 * 规则：
 *   · 空值 ⇒ { text: '', source: 'empty' }（不读 CWD、不猜工作区）
 *   · 多行值 ⇒ 当普通文字（哪怕第一行长得像路径），不读盘
 *   · 单行且是明确的绝对路径（POSIX / Windows 盘符 / UNC）或 `~/...` ⇒
 *     由宿主代码读取；目录只解析为其中的 AGENTS.md
 *   · 路径不存在 / 读不到 / 目录里没有 AGENTS.md ⇒ { text: '', source: 'missing' }
 *   · 内容截断到 40000 字符
 *   · 返回的 source 供宿主记账用，**绝不进入模型提示词或普通日志**
 * ============================================================================
 */
import { homedir } from 'node:os'
import * as nodeFs from 'node:fs'

export const PERSONA_TEXT_LIMIT = 40_000

const POSIX_ABS_RE = /^\//
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const UNC_RE = /^\\\\[^\\]+\\[^\\]+/
const TILDE_RE = /^~\//

/** 是否是「明确的路径」：只认这几种，绝不把相对路径按 CWD 解析。 */
function isExplicitPath(value) {
  return POSIX_ABS_RE.test(value)
    || WINDOWS_DRIVE_RE.test(value)
    || UNC_RE.test(value)
    || TILDE_RE.test(value)
}

function joinPath(base, child) {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return `${base.replace(/[\\/]+$/, '')}${sep}${child}`
}

function capText(text) {
  return text.length > PERSONA_TEXT_LIMIT ? text.slice(0, PERSONA_TEXT_LIMIT) : text
}

/**
 * @param {object} options
 * @param {unknown} options.value 配置里的人设值（文字或显式路径）
 * @param {string} [options.homeDir] 用于展开 `~/` 的家目录
 * @param {object} [options.fsImpl] 注入的文件系统（需含 statSync / readFileSync）
 * @returns {{ text: string, source: string }}
 */
export function loadPersonaSource({ value, homeDir = homedir(), fsImpl = nodeFs } = {}) {
  if (typeof value !== 'string') return { text: '', source: 'empty' }
  const trimmed = value.trim()
  if (!trimmed) return { text: '', source: 'empty' }
  if (trimmed.includes('\n') || trimmed.includes('\r')) {
    return { text: capText(trimmed), source: 'literal' }
  }
  if (!isExplicitPath(trimmed)) {
    return { text: capText(trimmed), source: 'literal' }
  }

  let target = trimmed
  if (TILDE_RE.test(target)) {
    const home = typeof homeDir === 'string' ? homeDir : homedir()
    target = joinPath(home, target.slice(2))
  }

  try {
    const stat = fsImpl.statSync(target)
    if (stat && typeof stat.isDirectory === 'function' && stat.isDirectory()) {
      target = joinPath(target, 'AGENTS.md')
      // 目录只解析到 AGENTS.md；它不存在时按 missing 处理，不做无谓读取
      const inner = fsImpl.statSync(target)
      if (inner && typeof inner.isDirectory === 'function' && inner.isDirectory()) {
        return { text: '', source: 'missing' }
      }
    }
  } catch {
    return { text: '', source: 'missing' }
  }

  try {
    const raw = fsImpl.readFileSync(target, 'utf8')
    const text = typeof raw === 'string' ? raw : String(raw ?? '')
    return { text: capText(text), source: target }
  } catch {
    return { text: '', source: 'missing' }
  }
}
