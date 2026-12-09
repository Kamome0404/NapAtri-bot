// Atori Runtime 09: one request on the host's already verified Chat Completions route.
// No route discovery, retries, credential logging, or delivery.
import { schemas, evidenceSchemas, actionSchemas } from './evidence-tools.mjs'
import { MAX_RECENT_TURNS } from './context-view.mjs'
import { outputTokenBudget } from '../model-token-budget.mjs'

// Nominal caller limit. The wire budget is scaled in encode for both checks and sending.
export const MAX_OUTPUT_TOKENS = 4_096
export const MAX_DRAFT_BYTES = 16_000
// Discard the whole payload, not only its tags: arguments may contain private data.
export const hasToolProtocolText = text => typeof text === 'string' && /DSML|tool_calls/i.test(text.normalize('NFKC'))
const MAX_REQUEST_BYTES = 96_000
const MAX_RESPONSE_BYTES = 131_072
const MAX_REASONING_BYTES = 48_000
const MAX_MESSAGES = 2 * MAX_RECENT_TURNS + 6 // system, current input, and up to two tool pairs.
const MAX_TOOL_ARGUMENT_BYTES = 1_024
const MAX_TOOL_RESULT_BYTES = 4_096
const TOOL_ID = /^[A-Za-z0-9_.-]{1,128}$/
const TOOLSETS = [...Object.values(evidenceSchemas), actionSchemas]
const TOOL_NAMES = new Set(TOOLSETS.flat().map(tool => tool.function.name))
const replyToolsets = new WeakSet()
const TOOL_WIRE_NAME = /^[A-Za-z0-9_-]{1,64}$/u
const toolsetKnown = tools => TOOLSETS.includes(tools) || replyToolsets.has(tools)
const toolNameAllowed = (name, tools) => tools ? tools.some(spec => spec.function.name === name) : TOOL_NAMES.has(name)

// Register a detached declaration only at the authenticated SDK bridge. This
// does not grant invocation; the original turn still holds a one-use ticket.
export function verifiedReplyToolset(offered) {
  if (!Array.isArray(offered) || offered.length < 1 || offered.length > 8) return null
  try {
    const bytes = JSON.stringify(offered)
    if (Buffer.byteLength(bytes, 'utf8') > 12_000) return null
    const names = new Set(), tools = []
    const freeze = value => {
      if (value && typeof value === 'object') { for (const field of Object.values(value)) freeze(field); Object.freeze(value) }
      return value
    }
    for (const spec of JSON.parse(bytes)) {
      const def = spec?.function
      if (spec?.type !== 'function' || !def || typeof def !== 'object' || typeof def.name !== 'string' ||
          !TOOL_WIRE_NAME.test(def.name) || names.has(def.name) || typeof def.description !== 'string' ||
          !def.parameters || typeof def.parameters !== 'object' || Array.isArray(def.parameters)) return null
      names.add(def.name)
      tools.push(freeze({ type:'function', function:{name:def.name,description:def.description,parameters:def.parameters} }))
    }
    Object.freeze(tools);replyToolsets.add(tools)
    return tools
  } catch { return null }
}
export const isVerifiedReplyToolset = tools => replyToolsets.has(tools)
const USAGE_FIELDS = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens']
const EFFORTS = new Set(['low', 'high', 'max'])
const textFits = (text, bytes) => typeof text === 'string' && text.length <= bytes && Buffer.byteLength(text, 'utf8') <= bytes
const invalid = (reason, usage = null, protocolDetail) => Object.freeze({ kind: 'invalid', reason, usage,
  ...(protocolDetail ? { protocolDetail } : {}) })

export function completionUsage(input) {
  const numeric = {}
  for (const key of USAGE_FIELDS) {
    const value = input?.[key]
    if (Number.isSafeInteger(value) && value >= 0) numeric[key] = value
  }
  return Object.keys(numeric).length ? Object.freeze(numeric) : null
}

/** Only retain the fields used to continue this exact provider tool call. */
function projectAssistantToolStep(message, thinking, tools) {
  if (message?.role !== 'assistant') return 'message_role'
  if (!Array.isArray(message.tool_calls) || message.tool_calls.length !== 1) return 'tool_count'
  const item = message.tool_calls[0]
  const { id, type } = item ?? {}
  const name = item?.function?.name
  const raw = item?.function?.arguments
  if (type !== 'function' || typeof id !== 'string' || id.length > 128 || !TOOL_ID.test(id) || id !== id.trim() ||
      !toolNameAllowed(name, tools)) return 'tool_identity'
  if (!textFits(raw, MAX_TOOL_ARGUMENT_BYTES)) return 'tool_arguments_shape'
  const content = message.content ?? null
  if (content !== null && !textFits(content, MAX_TOOL_RESULT_BYTES)) return 'tool_content_shape'
  const reasoning = message.reasoning_content
  if (thinking === true && !textFits(reasoning, MAX_REASONING_BYTES)) return 'tool_reasoning_shape'
  if (thinking === false && reasoning != null && reasoning !== '') return 'tool_reasoning_shape'
  if (thinking === undefined && reasoning != null && !textFits(reasoning, MAX_REASONING_BYTES)) return 'tool_reasoning_shape'
  const call = Object.freeze({ id, type, function: Object.freeze({ name, arguments: raw }) })
  const assistant = Object.freeze({ role: 'assistant', content, tool_calls: Object.freeze([call]),
    ...(thinking !== false && typeof reasoning === 'string' ? { reasoning_content: reasoning } : {}) })
  return { call, assistant }
}

export function assistantToolStep(message, thinking, tools) {
  const step = projectAssistantToolStep(message, thinking, tools)
  return typeof step === 'string' ? null : step
}

function wireMessages(input, thinking, tools) {
  if (!Array.isArray(input) || !input.length || input.length > MAX_MESSAGES) return null
  const messages = []
  const ids = new Set()
  let bytes = 0
  let last = 'system'
  const push = message => {
    bytes += Buffer.byteLength(JSON.stringify(message), 'utf8')
    if (bytes > MAX_REQUEST_BYTES) return false
    messages.push(message)
    return true
  }
  for (let i = 0; i < input.length; i++) {
    const row = input[i]
    if (row?.role === 'assistant' && row.tool_calls != null) {
      if (!tools || (last !== 'user' && last !== 'tool') || ids.size >= 2) return null
      const step = assistantToolStep(row, thinking, tools)
      const reply = input[++i]
      if (!step || !tools.some(spec => spec.function.name === step.call.function.name) || ids.has(step.call.id) || reply?.role !== 'tool' || reply.tool_call_id !== step.call.id ||
          !textFits(reply.content, MAX_TOOL_RESULT_BYTES) || !reply.content.trim()) return null
      if (!push(step.assistant) || !push({ role: 'tool', content: reply.content, tool_call_id: step.call.id })) return null
      ids.add(step.call.id)
      last = 'tool'
      continue
    }
    const role = i === 0 && row?.role === 'system' ? 'system' : last === 'user' ? 'assistant' : 'user'
    if (ids.size || row?.role !== role || !textFits(row.content, MAX_REQUEST_BYTES - bytes) || !row.content.trim() ||
        !push({ role, content: row.content })) return null
    last = role
  }
  return last === 'user' || last === 'tool' ? messages : null
}

function cancelBody(response) {
  try { void response?.body?.cancel().catch(() => {}) } catch {}
}

async function readJson(response, signal) {
  const reader = response.body.getReader()
  const buffer = Buffer.allocUnsafe(MAX_RESPONSE_BYTES)
  let size = 0
  let finished = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) { finished = true; break }
      if (!(value instanceof Uint8Array) || !value.byteLength || value.byteLength > MAX_RESPONSE_BYTES - size) {
        throw new Error('provider_body_limit')
      }
      buffer.set(value, size)
      size += value.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)))
  } finally {
    if (!finished) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** `verifiedMode` is a host capability assertion, never inferred from a model name. */
export function createChatCompletion({ route, fetchImpl = globalThis.fetch, maxRequestBytes = MAX_REQUEST_BYTES } = {}) {
  const { endpoint: address, model, key, verifiedMode, routeRev, temperature, reasoningEffort } = route ?? {}
  const thinking = verifiedMode === 'thinking-native-v1'
  if ((!thinking && verifiedMode !== 'nonthinking-native-v1') || !Number.isSafeInteger(routeRev) || routeRev < 0 ||
      typeof fetchImpl !== 'function' || !Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1 || maxRequestBytes > MAX_REQUEST_BYTES ||
      typeof address !== 'string' || address.length > 2048 || /[\s\\?#]/u.test(address) ||
      typeof model !== 'string' || model.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model) || model !== model.trim() ||
      typeof key !== 'string' || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key) || key !== key.trim() ||
      (temperature != null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) ||
      (reasoningEffort != null && (thinking ? !EFFORTS.has(reasoningEffort) : reasoningEffort !== 'none'))) {
    throw new TypeError('route_not_verified')
  }
  let endpoint
  try { endpoint = new URL(address) } catch { throw new TypeError('route_not_verified') }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !endpoint.pathname.endsWith('/chat/completions')) throw new TypeError('route_not_verified')
  const url = endpoint.href

  // One encoder for admission and the actual HTTP body, including tool schema,
  // the provider's reasoning replay, and JSON escaping.
  const encode = (messages, maxTokens, tools, toolChoice) => JSON.stringify({ model, messages, stream: false,
    max_tokens: outputTokenBudget(maxTokens), thinking: { type: thinking ? 'enabled' : 'disabled' },
    ...(!thinking && temperature != null ? { temperature } : {}),
    ...(thinking && reasoningEffort != null ? { reasoning_effort: reasoningEffort } : {}),
    ...(tools ? { tools, tool_choice: toolChoice } : {}) })
  const bytes = body => Buffer.byteLength(body, 'utf8')

  function prepare(request) {
    const { messages, tools, toolChoice, maxTokens, signal, routeRev: requestedRoute } = request ?? {}
    const withTools = toolsetKnown(tools)
    if (requestedRoute !== routeRev || !(signal instanceof AbortSignal) || !Number.isSafeInteger(maxTokens) ||
        maxTokens < 1 || maxTokens > MAX_OUTPUT_TOKENS ||
        (withTools ? toolChoice !== 'auto' && toolChoice !== 'none' : tools !== undefined || toolChoice !== undefined)) return null
    const wire = wireMessages(messages, thinking, tools)
    return wire ? { body: encode(wire, maxTokens, tools, toolChoice), tools, toolChoice } : null
  }

  async function complete(request) {
    const signal = request?.signal
    if (signal instanceof AbortSignal && signal.aborted) return invalid('provider_cancelled')
    try {
      const packet = prepare(request)
      if (!packet) return invalid('request_invalid')
      const { body, tools, toolChoice } = packet
      if (bytes(body) > maxRequestBytes) return invalid('request_too_large')
      signal.throwIfAborted()
      const response = await fetchImpl(url, { method: 'POST', signal, redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body })
      if (signal.aborted || response?.redirected || response?.status !== 200 || response.ok !== true) {
        cancelBody(response)
        return invalid(signal.aborted ? 'provider_cancelled' : response?.status === 429 ? 'provider_rate_limited' : 'provider_http')
      }
      const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (!response.body || mime !== 'application/json') {
        cancelBody(response)
        return invalid('provider_response')
      }
      const result = await readJson(response, signal)
      const usage = completionUsage(result?.usage)
      const choice = Array.isArray(result?.choices) && result.choices.length === 1 ? result.choices[0] : null
      const message = choice?.message
      if (result?.model !== model) return invalid('provider_protocol', usage, 'model_mismatch')
      if (choice?.index !== 0) return invalid('provider_protocol', usage, 'choice_shape')
      if (message?.role !== 'assistant') return invalid('provider_protocol', usage, 'message_role')
      if (message.function_call != null) return invalid('provider_protocol', usage, 'legacy_function_call')
      if (message.refusal) return invalid('provider_protocol', usage, 'provider_refusal')
      if (message.server_tool_calls != null && (!Array.isArray(message.server_tool_calls) || message.server_tool_calls.length)) {
        return invalid('provider_protocol', usage, 'unexpected_server_tool')
      }
      if (!thinking && message.reasoning_content != null && message.reasoning_content !== '') return invalid('provider_mode', usage)
      if (choice.finish_reason === 'tool_calls') {
        if (!tools || toolChoice !== 'auto') return invalid('provider_protocol', usage, 'tool_when_disabled')
        const step = projectAssistantToolStep(message, thinking, tools)
        if (typeof step === 'string') return invalid('provider_protocol', usage, step)
        return tools.some(spec => spec.function.name === step.call.function.name) ? Object.freeze({ kind: 'tool', ...step, usage })
          : invalid('provider_protocol', usage, 'tool_identity')
      }
      if (choice.finish_reason !== 'stop' || (message.tool_calls != null &&
          (!Array.isArray(message.tool_calls) || message.tool_calls.length)) ||
          !textFits(message.content, MAX_DRAFT_BYTES) || !message.content.trim()) return invalid('provider_not_final', usage)
      return Object.freeze({ kind: 'final', text: message.content.trim(), usage })
    } catch { return invalid(signal?.aborted ? 'provider_cancelled' : 'provider_unavailable') }
  }

  return Object.freeze(Object.assign(complete, {
    messageBudget(maxTokens, toolset = false) {
      // Leave exactly the envelope outside the serialized messages array.
      const tools = toolset === true ? schemas : toolset || undefined
      if (tools && !toolsetKnown(tools)) throw new TypeError('unrecognized_toolset')
      return maxRequestBytes - (bytes(encode([], maxTokens, tools, 'auto')) - 2)
    },
    fitsRequest(request) {
      try { const packet = prepare(request); return !!packet && bytes(packet.body) <= maxRequestBytes }
      catch { return false }
    },
  }))
}
