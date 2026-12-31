/**
 * selfcheck.mjs —— 独立 MCP 服务包的本地预检
 * ============================================================================
 * 不依赖 DSH、不碰真实 app home / 凭证 / 网络：
 *   ① 检查 package.json 元数据（MCP/daemon 入口、bin、依赖固定版本、不应再有 DSH 字段）；
 *   ② 检查包内运行时 JS 没有 DSH 专属依赖或旧入口 import；
 *   ③ 在临时 app home + 回环临时端口上真启动一次 daemon，用官方 MCP SDK 客户端
 *      Streamable HTTP 握手、tools/list、调用 bili_status，然后优雅停止并清理临时目录。
 *
 * 用法：`node selfcheck.mjs`
 * 退出码：0 = 通过；1 = 有问题
 * ============================================================================
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const failures = []
const fail = (msg, e) => {
  failures.push(msg)
  console.error(`✗ ${msg}`)
  if (e) console.error(`  ${e?.name ?? 'Error'}: ${e?.message ?? e}`)
  const frame = String(e?.stack ?? '').split('\n').slice(1, 4).join('\n')
  if (frame) console.error(frame)
}
const check = (cond, msg) => {
  if (cond) console.log(`✓ ${msg}`)
  else fail(msg)
}

let started = null
let home = null
let client = null
let exitCode = 0

try {
  /* ────────────── ① package.json ────────────── */
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  check(pkg.type === 'module', 'package.json：type = module')
  check(typeof pkg.main === 'string' && existsSync(path.join(ROOT, pkg.main)), `package.json：main 指向存在的入口（${pkg.main}）`)
  check(pkg.exports && typeof pkg.exports['.'] === 'string' && existsSync(path.join(ROOT, pkg.exports['.'])), 'package.json：exports["."] 指向存在的入口')
  check(Boolean(pkg.exports && pkg.exports['./package.json'] === './package.json'), 'package.json：保留 ./package.json 导出')
  check(!pkg.exports || pkg.exports['./client'] === undefined, 'package.json：不再导出 DSH ./client')
  const binPath = typeof pkg.bin?.['awesome-bilibili-bot'] === 'string' ? pkg.bin['awesome-bilibili-bot'] : ''
  check(binPath && existsSync(path.join(ROOT, binPath)), `package.json：bin awesome-bilibili-bot 指向存在的文件（${binPath}）`)
  if (binPath) {
    const stat = statSync(path.join(ROOT, binPath))
    const firstLine = readFileSync(path.join(ROOT, binPath), 'utf8').split('\n')[0]
    check(firstLine.startsWith('#!'), 'bin 入口带 shebang')
    if (process.platform !== 'win32') check((stat.mode & 0o111) !== 0, 'bin 入口可执行')
  }
  check(pkg.dependencies?.['@modelcontextprotocol/sdk'] === '1.32.2', 'package.json：@modelcontextprotocol/sdk 固定 1.32.2')
  check(Object.keys(pkg.dependencies ?? {}).length === 1, 'package.json：运行时依赖只剩 MCP SDK')
  check(!pkg.dsh && !pkg.peerDependencies && !pkg.peerDependenciesMeta, 'package.json：无 DSH 插件/peer 元数据')
  check(!Object.keys(pkg.dependencies ?? {}).some((name) => name.startsWith('@deepseek-ai/')), 'package.json：无 @deepseek-ai/* 依赖')
  check(pkg.engines?.node === '>=22' && !pkg.engines?.dsh, 'package.json：仅要求 Node >=22')
  const files = Array.isArray(pkg.files) ? pkg.files : []
  for (const required of ['bin', 'lib', 'server', 'prompts', 'vendor', 'README.md', 'LICENSE', 'NOTICE.md']) {
    check(files.includes(required), `package.json：files 包含 ${required}`)
  }
  for (const legacy of ['index.js', 'client.js', 'cordis.patch.yml', 'profile-template']) {
    check(!files.includes(legacy), `package.json：files 不再包含旧 DSH 文件 ${legacy}`)
  }

  /* ────────────── ② 运行时源码不引用 DSH / 旧入口 ────────────── */
  const walkJs = (dir) => {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walkJs(full))
      else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) out.push(full)
    }
    return out
  }
  const runtimeFiles = ['bin', 'server', 'lib']
    .map((dir) => path.join(ROOT, dir))
    .filter((dir) => existsSync(dir))
    .flatMap(walkJs)
  const forbiddenSpecifier = /^(?:@deepseek-ai\/|(?:\.\.?\/)+(?:lib\/)?(?:hostdeps|uvfetch|diagnose|uid)\.mjs$|(?:\.\.?\/)+(?:client|index)\.js$)/m
  const importPatterns = [
    /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  let badImports = []
  for (const file of runtimeFiles) {
    const text = readFileSync(file, 'utf8')
    for (const re of importPatterns) {
      for (const match of text.matchAll(re)) {
        if (forbiddenSpecifier.test(match[1])) badImports.push(`${path.relative(ROOT, file)} -> ${match[1]}`)
      }
    }
  }
  check(badImports.length === 0, `运行时 JS 无 DSH/旧入口 import/require（扫描 ${runtimeFiles.length} 个文件）${badImports.length ? `：${badImports.join('; ')}` : ''}`)
  for (const asset of ['vendor/bilibili-mcp/mcp_server.py', 'lib/asr.py', 'lib/pack.py', 'lib/favops.py', 'prompts/duty.md']) {
    check(existsSync(path.join(ROOT, asset)), `包含运行时资源 ${asset}`)
  }

  /* ────────────── ③ 临时 daemon + MCP SDK 握手 ────────────── */
  const { startDaemon } = await import('./server/daemon.mjs')
  const { loadOrCreateLocalToken } = await import('./lib/local-auth.mjs')
  const { REQUIRED_TOOL_NAMES } = await import('./lib/mcp-tool-definitions.mjs')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')

  home = mkdtempSync(path.join(tmpdir(), 'awesome-bilibili-bot-selfcheck-'))
  const logs = []
  const push = (level) => (...args) => logs.push(`${level}: ${args.map(String).join(' ')}`)
  started = await startDaemon({
    appHome: home,
    env: {},
    port: 0,
    logger: { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug'), log: push('log') },
  })
  check(started.ok === true, 'daemon 在临时 app home 启动成功')
  check(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(started.endpoint ?? ''), `daemon 仅监听回环临时端口（${started.endpoint}）`)
  const token = loadOrCreateLocalToken({ appHome: home })
  check(typeof token === 'string' && token.length > 0, '本地 bearer 令牌已生成')
  check(!logs.join('\n').includes(token), '日志未泄露本地令牌')

  const transport = new StreamableHTTPClientTransport(new URL(started.endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  client = new Client({ name: 'awesome-bilibili-bot-selfcheck', version: pkg.version ?? '0.0.0' })
  await client.connect(transport)
  const listed = await client.listTools()
  const names = listed.tools.map((tool) => tool.name)
  const missing = REQUIRED_TOOL_NAMES.filter((name) => !names.includes(name))
  check(missing.length === 0, `MCP tools/list 返回 ${names.length} 个工具（必需工具齐全）${missing.length ? `，缺少：${missing.join(', ')}` : ''}`)
  const status = await client.callTool({ name: 'bili_status', arguments: {} })
  check(status.isError === false && status.structuredContent?.ok === true, 'bili_status 调用成功且 ok=true')
  check(status.structuredContent?.provider?.status === 'unconfigured', 'bili_status 如实报告 Provider 未配置')
  await client.close()
  client = null
  const stopped = await started.stop('selfcheck')
  started = null
  check(stopped?.ok === true && Array.isArray(stopped.errors) && stopped.errors.length === 0, 'daemon 优雅停止且无清理错误')
  check(!existsSync(path.join(home, 'state', 'service.lock')), '停止后服务锁已释放')
} catch (error) {
  fail('selfcheck 执行失败', error)
} finally {
  if (client) {
    try { await client.close() } catch { /* 尽力清理 */ }
  }
  if (started) {
    try { await started.stop('selfcheck_error') } catch { /* 尽力清理 */ }
  }
  if (home) {
    try { rmSync(home, { recursive: true, force: true }) } catch { /* 清不掉就留着 */ }
  }
}

if (failures.length > 0) {
  console.error(`\nselfcheck 失败：${failures.length} 项未通过`)
  exitCode = 1
} else {
  console.log('\nselfcheck 全部通过（临时目录已清理，未触碰真实 app home / 凭证）')
}
process.exitCode = exitCode
