/**
 * lib/app-home.mjs —— 独立版的家目录解析（不依赖 DSH context）
 * ============================================================================
 * 优先级：显式 override → BILI_DUTY_HOME → **项目目录本身（package root）**
 * → 平台数据目录（Linux: XDG_DATA_HOME，Windows: LOCALAPPDATA）→ 平台默认目录
 * （~/.local/share 或 ~/AppData/Local）。
 *
 * 本项目按「把仓库/项目目录本身当 app home」部署：从源码目录直接运行时，config、
 * 凭证、报告、`.hf-cache` 等都落在项目目录下；只有包位于 node_modules（npm 全局安装，
 * 包目录不该写用户数据）时才退回平台数据目录。BILI_DUTY_HOME 仍可显式覆盖。
 * 解析出的目录会被递归创建，返回值一定是绝对路径。
 * ============================================================================
 */
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_DIR = 'awesome-bilibili-bot'
/** 本包所在目录（源码部署时即项目目录本身）。 */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NODE_MODULES_RE = /(?:^|[\\/])node_modules(?:[\\/]|$)/

function clean(value) {
  if (typeof value !== 'string') return ''
  return value.trim()
}

export function resolveAppHome({
  env = process.env,
  homeDir = homedir(),
  override,
  platform = process.platform,
  create = true,
  packageRoot = PACKAGE_ROOT,
} = {}) {
  const isWin = platform === 'win32'
  const p = isWin ? path.win32 : path.posix
  const e = env || {}
  const rawBase = homeDir || homedir()
  const base = p.isAbsolute(rawBase) ? p.normalize(rawBase) : p.resolve(rawBase)

  // 相对路径以 homeDir 为基准，避免解析到当前工作目录（可能在插件包里）。
  const absolute = (value) => {
    const v = clean(value)
    return p.isAbsolute(v) ? p.normalize(v) : p.resolve(base, v)
  }

  const overridePath = clean(override)
  let dir
  const projectRoot = clean(packageRoot)
  const projectIsInstalled = projectRoot !== '' && NODE_MODULES_RE.test(projectRoot)
  if (overridePath) {
    dir = absolute(overridePath)
  } else if (clean(e.BILI_DUTY_HOME)) {
    dir = absolute(e.BILI_DUTY_HOME)
  } else if (projectRoot !== '' && !projectIsInstalled) {
    dir = p.isAbsolute(projectRoot) ? p.normalize(projectRoot) : p.resolve(base, projectRoot)
  } else if (isWin) {
    const localAppData = clean(e.LOCALAPPDATA)
    dir = localAppData ? p.join(absolute(localAppData), APP_DIR) : p.join(base, 'AppData', 'Local', APP_DIR)
  } else {
    const xdgData = clean(e.XDG_DATA_HOME)
    dir = xdgData ? p.join(absolute(xdgData), APP_DIR) : p.join(base, '.local', 'share', APP_DIR)
  }

  // 只在当前宿主能理解这种路径写法时才落盘：在 Linux 上测 win32 路径时
  // `C:\...` 会被当成相对路径写进 cwd。
  const hostMatchesFlavor = isWin === (process.platform === 'win32')
  if (hostMatchesFlavor && create) mkdirSync(dir, { recursive: true })
  return dir
}
