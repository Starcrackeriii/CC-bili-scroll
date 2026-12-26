/**
 * lib/agent-core.mjs —— 有界模型-工具循环（Agent Core）
 * ============================================================================
 * 负责一轮任务内「调模型 -> 校验并执行白名单工具 -> 把有界结果交回模型」的循环，
 * 以及任务生命周期（queued -> running -> completed | failed | cancelled）的持久化。
 *
 * 契约：
 *   · 工具定义：{ name, description, validate(args) -> cleanArgs,
 *                 execute(cleanArgs, { taskId, signal }) -> JSON 兼容值 }
 *     可选 parameters（JSON Schema，缺省为 { type: 'object', properties: {} }）。
 *   · createAgentCore({ provider, taskStore, toolRegistry, limits, onEvent }) -> core
 *   · core.run({ taskId, messages, allowedTools, signal, taskSummary?, tools?, completionCheck? })
 *       -> { state, summary, usage, error }
 *     taskSummary 是可选的固定完成摘要（例如私信回复任务只记录安全状态，
 *     不把模型最终文本里的私信正文写进任务记录）。
 *     tools 可选：为本次运行提供**独立**的工具注册表（与构造期注册表同格式校验），
 *     本次只在这份注册表里解析工具；仍受 allowedTools 白名单约束。用于让某类任务
 *     （如私信回复）无视宿主基础注册表里的同名工具，强制使用本轮固定绑定的工具。
 *     completionCheck 可选：模型给出最终文本、准备标记 completed 前调用
 *     `completionCheck({ taskId, finalText, toolCalls })`；必须返回 true 或
 *     `{ ok: true }`，否则按 failed 结束（可带 `{ ok: false, code, message }`），
 *     用于防止「没有真正执行必需副作用却报告完成」。
 *   · core.cancel(taskId) -> boolean（协作式取消当前活动任务）
 *
 * 关键约束：
 *   · allowedTools 是本次运行的白名单；缺省为空（fail-closed），未注册的工具一律不暴露、
 *     不执行；不在白名单的已注册工具也不暴露、不执行。
 *   · 上限（默认值见 AGENT_CORE_DEFAULT_LIMITS）：maxTurns、maxToolCalls、timeoutMs、
 *     maxToolResultChars。达到上限以明确的 failed 错误码结束，不静默截断。
 *   · 模型/工具/校验/超时/取消/上限各有不同错误码并持久化；只有 transition 成功写入
 *     completed 后才返回 completed。taskStore.transition 是同步的 TaskStore 契约。
 *   · 开始运行要求任务可迁移到 running（通常是 queued）；迁移失败（not_found、
 *     already running/terminal 等）返回 failed + task_start_failed，不触碰任务、不调模型。
 *     同一核心内同一 taskId 并发运行返回 failed + task_already_active。
 *   · 传给 provider / tool 的 signal 由本核心统一管理：调用方 AbortSignal、cancel()、
 *     任务总超时都会协作式中止它。
 *   · onEvent 只发出阶段与计数（type/taskId/stage/turn/toolCalls/requestedToolCalls），
 *     不含提示词、凭证、私信正文或原始工具结果。
 *   · 错误消息返回与持久化前做凭证样式脱敏；工具结果只以有界 JSON 兼容形态进入对话。
 * ============================================================================
 */

/** 默认上限（测试或调用方可注入更小的值）。 */
export const AGENT_CORE_DEFAULT_LIMITS = Object.freeze({
  maxTurns: 12,
  maxToolCalls: 24,
  timeoutMs: 20 * 60_000,
  maxToolResultChars: 30_000,
})

/**
 * 工具结果里的图片附件约定：工具 execute 返回 `withToolImages(meta, images)`
 * （images: [{ data: base64, mimeType }]）。Agent Core 把 meta 放进 tool 消息，
 * 图片作为紧随其后的 user 消息内容块交给模型 —— base64 不进 tool 文本，
 * 也不进任务记录/摘要。未使用该约定的普通返回值保持原样。
 */
export const TOOL_RESULT_IMAGES = Symbol('bili-scroll.toolResultImages')
export function withToolImages(value, images) {
  return { [TOOL_RESULT_IMAGES]: true, value, images }
}

const TOOL_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/
const TOOL_IMAGE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const MAX_TOOL_IMAGE_COUNT = 6
const MAX_TOOL_IMAGE_BASE64_CHARS = 3_000_000

function splitToolResult(rawResult) {
  if (!isPlainObject(rawResult) || rawResult[TOOL_RESULT_IMAGES] !== true) {
    return { value: rawResult, images: [] }
  }
  const images = rawResult.images
  if (!Array.isArray(images) || images.length > MAX_TOOL_IMAGE_COUNT) {
    throw toolResultError(`tool images must be an array of at most ${MAX_TOOL_IMAGE_COUNT} items`)
  }
  const normalized = images.map((image, index) => {
    if (!isPlainObject(image)) throw toolResultError(`tool image #${index} must be an object`)
    const { data, mimeType } = image
    if (
      typeof data !== 'string'
      || data.length === 0
      || data.length > MAX_TOOL_IMAGE_BASE64_CHARS
      || !TOOL_IMAGE_BASE64_RE.test(data)
    ) {
      throw toolResultError(`tool image #${index} has invalid base64 data`)
    }
    if (typeof mimeType !== 'string' || !TOOL_IMAGE_MIME_RE.test(mimeType)) {
      throw toolResultError(`tool image #${index} has an unsupported mimeType`)
    }
    return { data, mimeType }
  })
  return { value: rawResult.value, images: normalized }
}

const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const EMPTY_SCHEMA = Object.freeze({ type: 'object', properties: {} })
const MAX_ERROR_MESSAGE_CHARS = 300
const MAX_ERROR_CODE_CHARS = 64
const MAX_SUMMARY_CHARS = 1000

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const TOKEN_SHAPE_RE = /\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi
const SECRET_PAIR_RE = /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|tokens|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

class CoreAbortError extends Error {
  constructor(reason) {
    super('agent core aborted')
    this.name = 'AbortError'
    this.code = 'ABORT_ERR'
    this.reason = reason
  }
}

function isAbortError(error) {
  return error instanceof CoreAbortError || error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

// ───────────────────────── 脱敏与规范化 ─────────────────────────

function redactText(text) {
  return String(text)
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(TOKEN_SHAPE_RE, '[REDACTED]')
    .replace(SECRET_PAIR_RE, '$1=[REDACTED]')
    .replace(URL_CRED_RE, '$1[REDACTED]@')
}

function sanitizeErrorMessage(error) {
  let raw
  if (typeof error === 'string') raw = error
  else if (error instanceof Error) raw = error.message || error.name
  else if (isPlainObject(error) && typeof error.message === 'string') raw = error.message
  else raw = error === undefined || error === null ? 'unknown error' : String(error)
  const cleaned = redactText(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const text = cleaned || 'unknown error'
  if (text.length <= MAX_ERROR_MESSAGE_CHARS) return text
  return `${text.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`
}

function sanitizeErrorCode(raw, fallback = 'error') {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!cleaned) return fallback
  return cleaned.slice(0, MAX_ERROR_CODE_CHARS)
}

function sanitizeSummary(text) {
  const cleaned = redactText(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
  return cleaned.slice(0, MAX_SUMMARY_CHARS)
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
}

function readTokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function readOptionalTokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function accumulateUsage(total, raw) {
  if (!isPlainObject(raw)) return
  const inputTokens = readTokenCount(raw.inputTokens ?? raw.prompt_tokens)
  const outputTokens = readTokenCount(raw.outputTokens ?? raw.completion_tokens)
  const rawTotal = raw.totalTokens ?? raw.total_tokens
  const totalTokens = typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0
    ? rawTotal
    : inputTokens + outputTokens
  total.inputTokens += inputTokens
  total.outputTokens += outputTokens
  total.totalTokens += totalTokens
  const promptDetails = isPlainObject(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : (isPlainObject(raw.input_tokens_details) ? raw.input_tokens_details : null)
  const cacheHit = readOptionalTokenCount(
    raw.cacheHitTokens
      ?? raw.cache_hit_tokens
      ?? raw.prompt_cache_hit_tokens
      ?? raw.cacheReadInputTokens
      ?? promptDetails?.cached_tokens,
  )
  const cacheMiss = readOptionalTokenCount(
    raw.cacheMissTokens ?? raw.cache_miss_tokens ?? raw.prompt_cache_miss_tokens,
  )
  if (cacheHit !== null || cacheMiss !== null) {
    const hit = cacheHit !== null ? cacheHit : Math.max(0, inputTokens - (cacheMiss ?? 0))
    const miss = cacheMiss !== null ? cacheMiss : Math.max(0, inputTokens - hit)
    total.cacheHitTokens = readTokenCount(total.cacheHitTokens) + hit
    total.cacheMissTokens = readTokenCount(total.cacheMissTokens) + miss
  }
}

// ───────────────────────── 工具结果有界化 ─────────────────────────

function toolResultError(message, cause) {
  const error = new Error(message)
  error.code = 'tool_result_invalid'
  if (cause !== undefined) error.cause = cause
  return error
}

/**
 * 只把 JSON 兼容、且序列化长度不超过 maxChars 的结果放进对话。
 * 超限时返回 { truncated: true, preview }，其 JSON 序列化长度同样不超过 maxChars；
 * 如果预算连这个包装都放不下，就退化为有界字符串。
 */
function boundToolResult(value, maxChars) {
  let serialized
  try {
    const json = JSON.stringify(value === undefined ? null : value)
    serialized = json === undefined ? 'null' : json
  } catch (cause) {
    throw toolResultError('tool result is not JSON-compatible', cause)
  }
  if (serialized.length <= maxChars) {
    try {
      return JSON.parse(serialized)
    } catch (cause) {
      throw toolResultError('tool result could not be serialized as JSON', cause)
    }
  }
  const overhead = JSON.stringify({ truncated: true, preview: '' }).length
  if (maxChars < overhead) return serialized.slice(0, maxChars)
  let low = 0
  let high = Math.min(serialized.length - 1, maxChars)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = JSON.stringify({ truncated: true, preview: serialized.slice(0, mid) })
    if (candidate.length <= maxChars) low = mid
    else high = mid - 1
  }
  return { truncated: true, preview: serialized.slice(0, low) }
}

// ───────────────────────── 中止竞速 ─────────────────────────

function raceAbort(value, signal) {
  const promise = Promise.resolve(value)
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(new CoreAbortError(signal.reason))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(new CoreAbortError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

// ───────────────────────── 构造期校验 ─────────────────────────

function normalizeLimits(raw) {
  if (raw === undefined) return { ...AGENT_CORE_DEFAULT_LIMITS }
  if (!isPlainObject(raw)) throw new TypeError('limits must be a plain object')
  const out = { ...AGENT_CORE_DEFAULT_LIMITS }
  const readInteger = (name, min) => {
    if (!hasOwn(raw, name) || raw[name] === undefined) return
    const value = raw[name]
    if (!Number.isInteger(value) || value < min) {
      throw new TypeError(`limits.${name} must be an integer >= ${min}`)
    }
    out[name] = value
  }
  readInteger('maxTurns', 1)
  readInteger('maxToolCalls', 0)
  readInteger('maxToolResultChars', 1)
  if (hasOwn(raw, 'timeoutMs') && raw.timeoutMs !== undefined) {
    const value = raw.timeoutMs
    if (
      typeof value !== 'number'
      || !Number.isFinite(value)
      || value <= 0
      || value > 2_147_483_647
    ) {
      throw new TypeError('limits.timeoutMs must be a finite number in (0, 2147483647]')
    }
    out.timeoutMs = value
  }
  return out
}

function normalizeToolRegistry(raw) {
  if (raw === undefined) return new Map()
  let items
  if (Array.isArray(raw)) items = raw
  else if (raw instanceof Map) items = [...raw.values()]
  else throw new TypeError('toolRegistry must be an array or Map')
  const registry = new Map()
  for (const def of items) {
    if (!isPlainObject(def)) throw new TypeError('each tool definition must be a plain object')
    if (typeof def.name !== 'string' || !TOOL_NAME_RE.test(def.name)) {
      throw new TypeError(`invalid tool name: ${String(def.name)}`)
    }
    if (typeof def.validate !== 'function') {
      throw new TypeError(`tool ${def.name} requires a validate function`)
    }
    if (typeof def.execute !== 'function') {
      throw new TypeError(`tool ${def.name} requires an execute function`)
    }
    if (def.description !== undefined && typeof def.description !== 'string') {
      throw new TypeError(`tool ${def.name} description must be a string`)
    }
    if (def.parameters !== undefined && !isPlainObject(def.parameters)) {
      throw new TypeError(`tool ${def.name} parameters must be a JSON Schema object`)
    }
    if (registry.has(def.name)) throw new TypeError(`duplicate tool name: ${def.name}`)
    registry.set(def.name, {
      name: def.name,
      description: typeof def.description === 'string' ? def.description : '',
      parameters: def.parameters === undefined ? EMPTY_SCHEMA : def.parameters,
      validate: def.validate,
      execute: def.execute,
    })
  }
  return registry
}

function normalizeCompletion(response) {
  if (!isPlainObject(response)) {
    return { ok: false, message: 'provider returned a non-object response' }
  }
  const { assistantMessage, toolCalls, usage } = response
  if (assistantMessage !== undefined && assistantMessage !== null && typeof assistantMessage !== 'string') {
    return { ok: false, message: 'provider assistantMessage must be a string' }
  }
  if (toolCalls !== undefined && toolCalls !== null && !Array.isArray(toolCalls)) {
    return { ok: false, message: 'provider toolCalls must be an array' }
  }
  return {
    ok: true,
    assistantMessage: typeof assistantMessage === 'string' ? assistantMessage : '',
    toolCalls: Array.isArray(toolCalls) ? toolCalls : [],
    usage,
  }
}

function validateRunInput({ taskId, messages, allowedTools, signal, taskSummary, completionCheck }) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new TypeError('taskId must be a non-empty string')
  }
  if (taskSummary !== undefined && taskSummary !== null) {
    if (typeof taskSummary !== 'string' || taskSummary.trim() === '') {
      throw new TypeError('taskSummary must be a non-empty string')
    }
  }
  if (completionCheck !== undefined && completionCheck !== null && typeof completionCheck !== 'function') {
    throw new TypeError('completionCheck must be a function')
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new TypeError('messages must be a non-empty array')
  }
  for (const message of messages) {
    if (!isPlainObject(message)) throw new TypeError('each message must be a plain object')
    if (!['system', 'user', 'assistant', 'tool'].includes(message.role)) {
      throw new TypeError('message role is invalid')
    }
  }
  let allowedList
  if (allowedTools === undefined) allowedList = []
  else if (!Array.isArray(allowedTools)) throw new TypeError('allowedTools must be an array of tool names')
  else allowedList = [...allowedTools]
  for (const name of allowedList) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('allowedTools must contain non-empty strings')
    }
  }
  if (signal !== undefined && signal !== null) {
    if (
      typeof signal !== 'object'
      || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function'
    ) {
      throw new TypeError('signal must be an AbortSignal')
    }
  }
  return {
    allowed: new Set(allowedList),
    callerSignal: signal ?? undefined,
    fixedSummary: typeof taskSummary === 'string' ? taskSummary : null,
    completionCheck: typeof completionCheck === 'function' ? completionCheck : null,
  }
}

// ───────────────────────── 核心 ─────────────────────────

export function createAgentCore({
  provider,
  taskStore,
  toolRegistry,
  limits,
  onEvent = () => {},
} = {}) {
  if (provider === null || typeof provider !== 'object' || typeof provider.complete !== 'function') {
    throw new TypeError('provider must expose a complete function')
  }
  if (taskStore === null || typeof taskStore !== 'object' || typeof taskStore.transition !== 'function') {
    throw new TypeError('taskStore must expose a transition function')
  }
  if (typeof onEvent !== 'function') throw new TypeError('onEvent must be a function')
  const effectiveLimits = normalizeLimits(limits)
  const registry = normalizeToolRegistry(toolRegistry)
  const active = new Map()

  async function run({
    taskId,
    messages,
    allowedTools,
    signal: callerSignal,
    taskSummary,
    tools,
    completionCheck,
  } = {}) {
    const { allowed, callerSignal: caller, fixedSummary, completionCheck: checkCompletion } = validateRunInput({
      taskId,
      messages,
      allowedTools,
      signal: callerSignal,
      taskSummary,
      completionCheck,
    })
    // 本轮工具注册表：给了 tools 就只在本轮注册表里查找（同名工具覆盖宿主基础表，重复不报错）。
    const runRegistry = tools === undefined || tools === null
      ? registry
      : normalizeToolRegistry(tools)

    if (active.has(taskId)) {
      return {
        state: 'failed',
        summary: null,
        usage: emptyUsage(),
        error: { code: 'task_already_active', message: 'task is already running in this agent core' },
      }
    }

    try {
      taskStore.transition(taskId, 'running', { stage: 'running' })
    } catch (error) {
      return {
        state: 'failed',
        summary: null,
        usage: emptyUsage(),
        error: { code: 'task_start_failed', message: sanitizeErrorMessage(error) },
      }
    }

    const providerTools = [...runRegistry.values()]
      .filter((tool) => allowed.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }))

    const controller = new AbortController()
    let stopReason = null
    const abortWith = (reason) => {
      if (stopReason === null) stopReason = reason
      if (!controller.signal.aborted) controller.abort(new CoreAbortError(stopReason))
    }
    const entry = {
      cancel() {
        abortWith('cancelled')
      },
    }
    active.set(taskId, entry)
    const runSignal = controller.signal
    let timer = null

    const onCallerAbort = () => abortWith('aborted')
    if (caller) {
      if (caller.aborted) abortWith('aborted')
      else caller.addEventListener('abort', onCallerAbort, { once: true })
    }
    timer = setTimeout(() => abortWith('timeout'), effectiveLimits.timeoutMs)

    const totalUsage = emptyUsage()
    let turn = 0
    let executedToolCalls = 0

    const emit = (event) => {
      try {
        onEvent({ ...event, taskId })
      } catch {
        // 进度监听器异常不能影响任务本身
      }
    }

    const finish = (state, { summary = null, error = null } = {}) => {
      const usageSnapshot = { ...totalUsage }
      const patch = { stage: state, usage: usageSnapshot }
      if (state === 'completed') patch.summary = summary
      if (error) patch.error = error
      let task
      try {
        task = taskStore.transition(taskId, state, patch)
      } catch (persistError) {
        const result = {
          state: 'failed',
          summary: null,
          usage: usageSnapshot,
          error: {
            code: 'task_persist_failed',
            message: `failed to persist ${state} state: ${sanitizeErrorMessage(persistError)}`,
          },
        }
        emit({ type: 'task_finished', stage: result.state, turn, toolCalls: executedToolCalls })
        return result
      }
      let result
      if (state === 'completed') {
        const persistedSummary = isPlainObject(task?.result) && typeof task.result.summary === 'string'
          ? task.result.summary
          : sanitizeSummary(summary)
        result = { state: 'completed', summary: persistedSummary, usage: usageSnapshot, error: null }
      } else {
        const persistedError = isPlainObject(task?.error)
          ? { code: task.error.code, message: task.error.message }
          : error
        result = { state, summary: null, usage: usageSnapshot, error: persistedError }
      }
      emit({ type: 'task_finished', stage: result.state, turn, toolCalls: executedToolCalls })
      return result
    }

    const fail = (code, message) => finish('failed', { error: { code, message: sanitizeErrorMessage(message) } })

    const abortOutcome = (reason) => {
      if (reason === 'cancelled') {
        return finish('cancelled', { error: { code: 'cancelled', message: 'Task cancelled' } })
      }
      if (reason === 'timeout') {
        return finish('failed', {
          error: { code: 'timeout', message: `Task timed out after ${effectiveLimits.timeoutMs}ms` },
        })
      }
      return finish('failed', { error: { code: 'aborted', message: 'Task aborted by caller' } })
    }

    const providerErrorResult = (error) => {
      if (isAbortError(error) && stopReason === null) {
        return finish('failed', { error: { code: 'aborted', message: sanitizeErrorMessage(error) } })
      }
      const rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : ''
      if (!rawCode) return fail('provider_error', sanitizeErrorMessage(error))
      const code = `provider_${sanitizeErrorCode(rawCode, 'error').slice(0, MAX_ERROR_CODE_CHARS - 'provider_'.length)}`
      return fail(code, sanitizeErrorMessage(error))
    }

    const loop = async () => {
      const conversation = [...messages]
      for (;;) {
        if (stopReason !== null) return abortOutcome(stopReason)
        if (turn >= effectiveLimits.maxTurns) {
          return fail('max_turns_exceeded', `task exceeded max turns (${effectiveLimits.maxTurns})`)
        }
        turn++

        let response
        try {
          const completion = provider.complete({
            messages: conversation.slice(),
            tools: providerTools,
            signal: runSignal,
          })
          response = await raceAbort(completion, runSignal)
        } catch (error) {
          if (stopReason !== null) return abortOutcome(stopReason)
          return providerErrorResult(error)
        }
        if (stopReason !== null) return abortOutcome(stopReason)

        const normalized = normalizeCompletion(response)
        if (!normalized.ok) return fail('provider_invalid_response', normalized.message)
        const { assistantMessage, toolCalls, usage: responseUsage } = normalized
        accumulateUsage(totalUsage, responseUsage)

        emit({
          type: 'model_response',
          stage: 'agent_loop',
          turn,
          toolCalls: executedToolCalls,
          requestedToolCalls: toolCalls.length,
        })
        if (stopReason !== null) return abortOutcome(stopReason)

        if (toolCalls.length === 0) {
          const finalText = assistantMessage.trim()
          if (finalText === '') {
            return fail('empty_response', 'provider returned no assistant text or tool calls')
          }
          if (checkCompletion) {
            let verdict
            try {
              verdict = checkCompletion({ taskId, finalText, toolCalls: executedToolCalls })
            } catch (error) {
              return fail('completion_check_failed', sanitizeErrorMessage(error))
            }
            const accepted = verdict === true || (isPlainObject(verdict) && verdict.ok === true)
            if (!accepted) {
              let code = 'completion_rejected'
              let message = 'task completion was rejected'
              if (isPlainObject(verdict) && verdict.ok === false) {
                if (typeof verdict.code === 'string' && verdict.code.trim() !== '') {
                  code = sanitizeErrorCode(verdict.code, 'completion_rejected')
                }
                if (typeof verdict.message === 'string' && verdict.message.trim() !== '') {
                  message = verdict.message
                }
              }
              return fail(code, message)
            }
          }
          return finish('completed', { summary: fixedSummary ?? finalText })
        }

        if (executedToolCalls + toolCalls.length > effectiveLimits.maxToolCalls) {
          return fail(
            'max_tool_calls_exceeded',
            `task exceeded max tool calls (${effectiveLimits.maxToolCalls})`,
          )
        }

        const calls = []
        for (const rawCall of toolCalls) {
          if (!isPlainObject(rawCall)) {
            return fail('provider_invalid_response', 'provider returned a malformed tool call')
          }
          if (typeof rawCall.id !== 'string' || rawCall.id.length === 0) {
            return fail('provider_invalid_response', 'provider tool call is missing an id')
          }
          if (typeof rawCall.name !== 'string' || rawCall.name.length === 0) {
            return fail('provider_invalid_response', 'provider tool call is missing a name')
          }
          const args = rawCall.arguments === undefined ? {} : rawCall.arguments
          if (!isPlainObject(args)) {
            return fail('tool_validation_failed', 'model tool call arguments must be a JSON object')
          }
          calls.push({ id: rawCall.id, name: rawCall.name, arguments: args })
        }

        conversation.push({
          role: 'assistant',
          content: assistantMessage,
          toolCalls: calls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })),
        })

        const pendingImages = []
        for (const call of calls) {
          if (stopReason !== null) return abortOutcome(stopReason)
          const tool = runRegistry.get(call.name)
          if (!tool) return fail('unknown_tool', `unknown tool: ${call.name}`)
          if (!allowed.has(call.name)) {
            return fail('tool_not_allowed', `tool is not allowed for this task: ${call.name}`)
          }

          let cleanArgs
          try {
            cleanArgs = tool.validate(call.arguments)
          } catch (error) {
            return fail(
              'tool_validation_failed',
              `invalid arguments for tool ${call.name}: ${sanitizeErrorMessage(error)}`,
            )
          }
          if (!isPlainObject(cleanArgs)) {
            return fail(
              'tool_validation_failed',
              `invalid arguments for tool ${call.name}: validator returned a non-object`,
            )
          }
          if (stopReason !== null) return abortOutcome(stopReason)

          let rawResult
          try {
            const pending = tool.execute(cleanArgs, { taskId, signal: runSignal })
            rawResult = await raceAbort(pending, runSignal)
          } catch (error) {
            if (stopReason !== null) return abortOutcome(stopReason)
            return fail(
              'tool_execution_failed',
              `tool ${call.name} failed: ${sanitizeErrorMessage(error)}`,
            )
          }
          if (stopReason !== null) return abortOutcome(stopReason)

          let boundedResult
          let toolImages = []
          try {
            const split = splitToolResult(rawResult)
            toolImages = split.images
            boundedResult = boundToolResult(split.value, effectiveLimits.maxToolResultChars)
          } catch (error) {
            return fail(
              'tool_result_invalid',
              `tool ${call.name} returned an invalid result: ${sanitizeErrorMessage(error)}`,
            )
          }

          conversation.push({ role: 'tool', toolCallId: call.id, content: boundedResult })
          if (toolImages.length > 0) pendingImages.push({ name: call.name, images: toolImages })
          executedToolCalls++
          emit({ type: 'tool_executed', stage: 'tool_call', turn, toolCalls: executedToolCalls })
        }

        if (pendingImages.length > 0) {
          const total = pendingImages.reduce((sum, entry) => sum + entry.images.length, 0)
          const parts = [{
            type: 'text',
            text: `工具返回了 ${total} 张图片附件（对应上面的工具结果，按顺序排列）：`
              + pendingImages.map((entry) => `${entry.name}×${entry.images.length}`).join('、')
              + '。请直接查看图片内容判断。',
          }]
          for (const entry of pendingImages) {
            for (const image of entry.images) {
              parts.push({
                type: 'image_url',
                image_url: { url: `data:${image.mimeType};base64,${image.data}` },
              })
            }
          }
          conversation.push({ role: 'user', content: parts })
        }
      }
    }

    let result
    try {
      emit({ type: 'task_started', stage: 'running', turn: 0, toolCalls: 0 })
      result = await loop()
    } catch (error) {
      result = fail('internal_error', sanitizeErrorMessage(error))
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (caller) caller.removeEventListener('abort', onCallerAbort)
      if (active.get(taskId) === entry) active.delete(taskId)
    }
    return result
  }

  function cancel(taskId) {
    if (typeof taskId !== 'string' || taskId.length === 0) return false
    const entry = active.get(taskId)
    if (!entry) return false
    entry.cancel()
    return true
  }

  return Object.freeze({ run, cancel })
}

export default createAgentCore
