/**
 * lib/bilibili-core.mjs —— 不依赖 DSH 的 B 站核心包装
 * ============================================================================
 * 只做一件事：把「起/停 Python MCP 子进程 + 转发 tools/call」包成 application
 * composition root 能直接拿到的对象。不碰 DSH ctx / profile / model / web server，
 * 也不自己实现 JSON-RPC 帧（那部分在 lib/mcp.mjs 的 McpClient 里）。
 *
 * - 懒启动：首次 start() 或 call()/callRaw() 前不创建、不启动子进程；
 * - 进程生命周期与 JSON-RPC 交给 McpClient，错误原样抛出，不吞成空结果；
 * - stop() 幂等；stop 之后再次 start() 会重新创建客户端。
 * ============================================================================
 */
import { McpClient } from './mcp.mjs'

const noop = () => {}

export function createBilibiliCore({
  pythonCommand,
  serverScript,
  cwd,
  env,
  log = noop,
  clientFactory,
} = {}) {
  // clientFactory 拿到的是 McpClient 构造参数（command / args / cwd / env / log）
  const makeClient = () => {
    const options = {
      command: pythonCommand,
      args: serverScript === undefined || serverScript === null ? [] : [serverScript],
      cwd,
      env,
      log,
    }
    return clientFactory ? clientFactory(options) : new McpClient(options)
  }

  let client = null
  let started = false
  let starting = null

  const start = () => {
    if (started) return Promise.resolve()
    if (starting) return starting
    const current = client || (client = makeClient())
    let promise
    promise = Promise.resolve()
      .then(() => {
        // stop() 可能在排队期间已经发生：此时绝不能再把子进程启动起来
        if (client !== current) return
        return current.start()
      })
      .then(() => { if (client === current) started = true })
      .catch((err) => {
        if (client === current) client = null   // 启动失败：丢掉落单，下次可重建
        throw err
      })
      .finally(() => { if (starting === promise) starting = null })
    starting = promise
    return promise
  }

  const stop = () => {
    const current = client
    client = null
    started = false
    starting = null
    current?.stop()
  }

  const call = async (toolName, args, options) => {
    await start()
    if (!client) throw new Error('B站核心已停止，无法调用工具')
    return client.call(toolName, args, options)
  }

  const callRaw = async (toolName, args, options) => {
    await start()
    if (!client) throw new Error('B站核心已停止，无法调用工具')
    return client.callRaw(toolName, args, options)
  }

  return { start, stop, call, callRaw }
}
