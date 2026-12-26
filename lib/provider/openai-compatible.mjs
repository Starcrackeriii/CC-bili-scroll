/**
 * lib/provider/openai-compatible.mjs —— 归一化的 OpenAI 兼容模型适配器
 * ============================================================================
 * 独立版只认识一种「归一化 Provider 契约」：
 *   1. 对话消息 role ∈ system | user | assistant | tool，content 为 JSON 兼容值；
 *      assistant 可带 toolCalls: [{ id, name, arguments }]；tool 消息带 toolCallId。
 *   2. tools 为 [{ name, description, parameters }]（parameters 是 JSON Schema）。
 *   3. complete() 返回 { assistantMessage, toolCalls, usage }，
 *      toolCalls 每项为 { id, name, arguments: object }。
 * 本文件是唯一知道 OpenAI /chat/completions 线格式的地方 —— 请求/响应转换都在这里。
 * 红线：API key 只放在 Authorization 头里；不写日志、不进错误消息、不回显请求头。
 * ============================================================================
 */

const MAX_PROVIDER_MESSAGE_CHARS = 300

export class ProviderError extends Error {
  constructor(message, { code = 'provider_error', status } = {}) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAbort(err, signal) {
  return Boolean(signal?.aborted) || err?.name === 'AbortError' || err?.code === 'ABORT_ERR'
}

function normalizeEndpoint(baseUrl) {
  let url
  try {
    url = new URL(baseUrl)
  } catch {
    throw new ProviderError('Provider baseUrl is not a valid URL', { code: 'invalid_config' })
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProviderError('Provider baseUrl must use http or https', { code: 'invalid_config' })
  }
  url.hash = ''
  const trimmed = url.pathname.replace(/\/+$/, '')
  url.pathname = trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
  return url.toString()
}

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/
const MAX_IMAGE_DATA_URL_CHARS = 3_000_000

function toProviderContentPart(part, supportsImages) {
  if (!isPlainObject(part)) throw new TypeError('user content parts must be objects')
  if (part.type === 'text') {
    if (typeof part.text !== 'string') throw new TypeError('text content part requires a string text')
    return { type: 'text', text: part.text }
  }
  if (part.type === 'image_url') {
    if (supportsImages !== true) {
      throw new ProviderError('Provider does not accept image input', { code: 'images_unsupported' })
    }
    const url = isPlainObject(part.image_url) ? part.image_url.url : undefined
    if (
      typeof url !== 'string'
      || url.length === 0
      || url.length > MAX_IMAGE_DATA_URL_CHARS
      || !IMAGE_DATA_URL_RE.test(url)
    ) {
      throw new TypeError('image content part requires a base64 image data URL')
    }
    return { type: 'image_url', image_url: { url } }
  }
  throw new TypeError(`Unsupported user content part type: ${String(part.type)}`)
}

function toProviderMessage(message, { supportsImages = false } = {}) {
  if (!isPlainObject(message)) throw new TypeError('Each message must be an object')
  switch (message.role) {
    case 'system':
      if (typeof message.content !== 'string') throw new TypeError('system message content must be a string')
      return { role: 'system', content: message.content }
    case 'user':
      if (message.content === undefined) throw new TypeError('user message requires content')
      if (Array.isArray(message.content)) {
        if (message.content.length === 0) throw new TypeError('user content array must not be empty')
        return {
          role: 'user',
          content: message.content.map((part) => toProviderContentPart(part, supportsImages)),
        }
      }
      if (typeof message.content !== 'string') {
        throw new TypeError('user message content must be a string or an array of content parts')
      }
      return { role: 'user', content: message.content }
    case 'assistant': {
      const content = message.content ?? null
      if (content !== null && typeof content !== 'string') {
        throw new TypeError('assistant message content must be a string or null')
      }
      if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content,
          tool_calls: message.toolCalls.map(toProviderToolCall),
        }
      }
      return { role: 'assistant', content: content ?? '' }
    }
    case 'tool': {
      if (typeof message.toolCallId !== 'string' || message.toolCallId.length === 0) {
        throw new TypeError('tool message requires toolCallId')
      }
      let content
      if (message.content === undefined) content = ''
      else if (typeof message.content === 'string') content = message.content
      else {
        const serialized = JSON.stringify(message.content)
        if (serialized === undefined) throw new TypeError('tool message content must be JSON-compatible')
        content = serialized
      }
      return { role: 'tool', tool_call_id: message.toolCallId, content }
    }
    default:
      throw new TypeError(`Unsupported message role: ${String(message.role)}`)
  }
}

function toProviderToolCall(toolCall) {
  if (!isPlainObject(toolCall)) throw new TypeError('toolCall must be an object')
  if (typeof toolCall.id !== 'string' || toolCall.id.length === 0) {
    throw new TypeError('toolCall requires an id')
  }
  if (typeof toolCall.name !== 'string' || toolCall.name.length === 0) {
    throw new TypeError('toolCall requires a name')
  }
  const args = toolCall.arguments ?? {}
  if (!isPlainObject(args)) throw new TypeError('toolCall arguments must be an object')
  return {
    id: toolCall.id,
    type: 'function',
    function: { name: toolCall.name, arguments: JSON.stringify(args) },
  }
}

function toProviderTools(tools) {
  if (tools === undefined) return []
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array')
  return tools.map((tool) => {
    if (!isPlainObject(tool)) throw new TypeError('Each tool must be an object')
    if (typeof tool.name !== 'string' || tool.name.length === 0) {
      throw new TypeError('Each tool requires a name')
    }
    const parameters = tool.parameters === undefined
      ? { type: 'object', properties: {} }
      : tool.parameters
    if (!isPlainObject(parameters)) throw new TypeError('tool parameters must be a JSON Schema object')
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters,
      },
    }
  })
}

function redact(text, secret) {
  let out = String(text)
  if (secret) out = out.split(secret).join('[redacted]')
  out = out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
  return out
}

function sanitizeProviderMessage(raw, secret) {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  let message = ''
  try {
    const parsed = JSON.parse(raw)
    if (isPlainObject(parsed)) {
      const candidates = [
        parsed.error?.message,
        typeof parsed.error === 'string' ? parsed.error : undefined,
        parsed.message,
        parsed.detail,
      ]
      const found = candidates.find((value) => typeof value === 'string' && value.length > 0)
      if (found) message = found
    }
  } catch {
    // 非 JSON 响应体：直接回退为原文
  }
  if (!message) message = raw
  const cleaned = redact(message, secret).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= MAX_PROVIDER_MESSAGE_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}…`
}

function normalizeToolCalls(rawCalls) {
  if (rawCalls === undefined || rawCalls === null) return []
  if (!Array.isArray(rawCalls)) {
    throw new ProviderError('Provider response tool_calls is not an array', { code: 'invalid_response' })
  }
  return rawCalls.map((toolCall) => {
    if (!isPlainObject(toolCall)) {
      throw new ProviderError('Provider returned a malformed tool call', { code: 'invalid_response' })
    }
    const { id, function: fn } = toolCall
    if (typeof id !== 'string' || id.length === 0) {
      throw new ProviderError('Provider tool call is missing id', { code: 'invalid_response' })
    }
    if (!isPlainObject(fn) || typeof fn.name !== 'string' || fn.name.length === 0) {
      throw new ProviderError('Provider tool call is missing function name', { code: 'invalid_response' })
    }
    let args
    if (fn.arguments === undefined || fn.arguments === null || fn.arguments === '') {
      args = {}
    } else if (typeof fn.arguments === 'string') {
      try {
        args = JSON.parse(fn.arguments)
      } catch {
        throw new ProviderError('Provider returned malformed JSON tool arguments', {
          code: 'malformed_tool_arguments',
        })
      }
    } else {
      args = fn.arguments
    }
    if (!isPlainObject(args)) {
      throw new ProviderError('Provider tool arguments must decode to an object', {
        code: 'malformed_tool_arguments',
      })
    }
    return { id, name: fn.name, arguments: args }
  })
}

function normalizeUsage(raw) {
  const count = (value) => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  )
  const optionalCount = (value) => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  )
  if (!isPlainObject(raw)) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const inputTokens = count(raw.prompt_tokens ?? raw.input_tokens)
  const outputTokens = count(raw.completion_tokens ?? raw.output_tokens)
  const totalRaw = raw.total_tokens ?? raw.totalTokens
  const totalTokens = typeof totalRaw === 'number' && Number.isFinite(totalRaw) && totalRaw >= 0
    ? totalRaw
    : inputTokens + outputTokens
  const out = { inputTokens, outputTokens, totalTokens }
  const promptDetails = isPlainObject(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : (isPlainObject(raw.input_tokens_details) ? raw.input_tokens_details : null)
  const cacheHitRaw = optionalCount(
    raw.prompt_cache_hit_tokens
      ?? raw.cache_hit_tokens
      ?? raw.cacheReadInputTokens
      ?? promptDetails?.cached_tokens,
  )
  const cacheMissRaw = optionalCount(raw.prompt_cache_miss_tokens ?? raw.cache_miss_tokens)
  if (cacheHitRaw !== null || cacheMissRaw !== null) {
    const cacheHitTokens = cacheHitRaw !== null ? cacheHitRaw : Math.max(0, inputTokens - (cacheMissRaw ?? 0))
    const cacheMissTokens = cacheMissRaw !== null ? cacheMissRaw : Math.max(0, inputTokens - cacheHitTokens)
    out.cacheHitTokens = cacheHitTokens
    out.cacheMissTokens = cacheMissTokens
  }
  return out
}

function parseCompletionResponse(body) {
  if (!isPlainObject(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
    throw new ProviderError('Provider response is missing choices', { code: 'invalid_response' })
  }
  const choice = body.choices[0]
  const message = choice?.message
  if (!isPlainObject(message)) {
    throw new ProviderError('Provider response is missing choice.message', { code: 'invalid_response' })
  }
  let assistantMessage
  if (message.content === null || message.content === undefined) assistantMessage = ''
  else if (typeof message.content === 'string') assistantMessage = message.content
  else {
    throw new ProviderError('Provider response message.content is not a string', { code: 'invalid_response' })
  }
  return {
    assistantMessage,
    toolCalls: normalizeToolCalls(message.tool_calls),
    usage: normalizeUsage(body.usage),
  }
}

export function createOpenAICompatibleProvider({
  baseUrl,
  model,
  apiKey,
  supportsImages = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new ProviderError('Provider API key is required', { code: 'missing_api_key' })
  }
  if (typeof model !== 'string' || model.trim().length === 0) {
    throw new ProviderError('Provider model is required', { code: 'invalid_config' })
  }
  if (typeof fetchImpl !== 'function') {
    throw new ProviderError('Provider fetch implementation is required', { code: 'invalid_config' })
  }
  const endpoint = normalizeEndpoint(baseUrl)
  const capabilitiesValue = Object.freeze({
    tools: true,
    images: supportsImages === true,
    parallelToolCalls: false,
  })

  return {
    capabilities() {
      return { ...capabilitiesValue }
    },

    async complete({ messages, tools, signal } = {}) {
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new TypeError('messages must be a non-empty array')
      }
      if (signal?.aborted) {
        throw new ProviderError('Provider request aborted', { code: 'aborted' })
      }

      const providerTools = toProviderTools(tools)
      const payload = {
        model: model.trim(),
        messages: messages.map((message) => toProviderMessage(message, { supportsImages: supportsImages === true })),
        stream: false,
      }
      if (providerTools.length > 0) {
        payload.tools = providerTools
        payload.tool_choice = 'auto'
      }

      let response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal,
        })
      } catch (err) {
        if (isAbort(err, signal)) {
          throw new ProviderError('Provider request aborted', { code: 'aborted' })
        }
        throw new ProviderError('Provider request failed: network error', { code: 'network_error' })
      }

      let raw
      try {
        raw = await response.text()
      } catch (err) {
        if (isAbort(err, signal)) {
          throw new ProviderError('Provider request aborted', { code: 'aborted' })
        }
        throw new ProviderError('Provider response could not be read', { code: 'network_error' })
      }

      const status = typeof response.status === 'number' ? response.status : 0
      const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300
      if (!ok) {
        const detail = sanitizeProviderMessage(raw, apiKey)
        const message = detail
          ? `Provider request failed with status ${status}: ${detail}`
          : `Provider request failed with status ${status}`
        throw new ProviderError(message, { code: 'http_error', status })
      }

      let body
      try {
        body = JSON.parse(raw)
      } catch {
        throw new ProviderError('Provider returned malformed JSON response', {
          code: 'invalid_response',
          status,
        })
      }
      return parseCompletionResponse(body)
    },
  }
}
