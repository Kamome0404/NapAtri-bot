// The operator selects Chat Completions endpoints. Native Flash wire quirks
// stay on the exact official route. Resolving a capability never probes any
// endpoint or copies a credential to a different configured API address.
export const RUNTIME_NATIVE_THINKING = 'thinking-native-v1'
export const RUNTIME_CHAT_COMPAT = 'openai-compatible-v1'
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
export const isLoopbackUrl = url => LOOPBACK.has(url?.hostname)
export const isChatModelId = id => typeof id === 'string' && /^[A-Za-z0-9._:/@+~-]{1,200}$/u.test(id)

export function modelBase(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim().replace(/\/+$/u, '').replace(/\/chat\/completions$/iu, '')
  if (!raw || raw.length > 2_000 || /[\s\\?#]/u.test(raw)) return ''
  try {
    const url = new URL(raw)
    if (url.username || url.password || !(url.protocol === 'https:' || url.protocol === 'http:' && isLoopbackUrl(url))) return ''
    return url.href.replace(/\/+$/u, '')
  } catch { return '' }
}

export const isNativeFlashChat = (base, model) => base === 'https://api.deepseek.com' && model === 'deepseek-flash'

export function chatOutputTokenField(llm) {
  const field = llm?.maxTokenField
  return field === undefined ? 'max_tokens' : field === 'max_tokens' || field === 'max_completion_tokens' ? field : null
}

export function runtimeModelProfile(llm) {
  if (llm?.runtimeEnabled === false || (llm?.runtimeEnabled !== undefined && llm.runtimeEnabled !== true)) return null
  const base = modelBase(llm?.baseUrl), model = llm?.model, maxTokenField = chatOutputTokenField(llm)
  if (!base || !isChatModelId(model) || !maxTokenField) return null
  const endpoint = `${base}/chat/completions`
  if (isNativeFlashChat(base, model)) {
    return Object.freeze({ endpoint, model, verifiedMode: RUNTIME_NATIVE_THINKING, reasoningEffort: 'low' })
  }
  return Object.freeze({ endpoint, model, verifiedMode: RUNTIME_CHAT_COMPAT, maxTokenField })
}

export const isChatApiKey = key => typeof key === 'string' && /^[\x21-\x7e]{1,4096}$/u.test(key)

// With no override, use the primary provider. A different address needs its
// own key (or a no-auth loopback endpoint); an empty key never crosses hosts.
export function capabilityModelRoute(llm, capability) {
  if (!['toolApi', 'visionApi'].includes(capability) || (llm?.runtimeEnabled !== undefined && llm.runtimeEnabled !== true)) return null
  const override = llm?.[capability]
  if (override !== undefined && (!override || typeof override !== 'object' || Array.isArray(override) ||
      Object.keys(override).some(key => !['baseUrl', 'model', 'apiKey', 'maxTokenField'].includes(key)))) return null
  const primary = modelBase(llm?.baseUrl)
  const baseUrl = override?.baseUrl === undefined ? primary : modelBase(override.baseUrl)
  if (baseUrl !== primary && override?.model === undefined) return null
  const profile = runtimeModelProfile({ baseUrl, model: override?.model === undefined ? llm?.model : override.model,
    maxTokenField: override?.maxTokenField === undefined ? (baseUrl === primary ? llm?.maxTokenField : undefined) : override.maxTokenField })
  if (!profile || (override?.apiKey !== undefined && (typeof override.apiKey !== 'string' || (override.apiKey.trim() && override.baseUrl === undefined)))) return null
  const key = String(override?.apiKey || (baseUrl === primary ? llm?.apiKey : '') ||
    (isLoopbackUrl(new URL(profile.endpoint)) ? 'local' : '')).trim()
  return isChatApiKey(key) ? Object.freeze({ ...profile, key }) : null
}

// Masked WebUI patches preserve stored secrets. A retained capability secret
// must not follow an address change; the operator can replace the binding
// and credential together in the local configuration file.
export function capabilityCredentialAddressChanged(previous, next) {
  return ['toolApi', 'visionApi'].some(name => {
    const from = previous?.[name], to = next?.[name]
    return typeof from?.apiKey === 'string' && !!from.apiKey.trim() && from.apiKey === to?.apiKey &&
      modelBase(from.baseUrl ?? previous.baseUrl) !== modelBase(to.baseUrl ?? next.baseUrl)
  })
}

// Some compatibility gateways use text parts or wrap a public answer in a
// leading think block. Never promote separate reasoning metadata to an answer.
export function compatibleAnswerText(content, maxBytes) {
  if (Array.isArray(content)) {
    if (!content.length || content.length > 64 || content.some(part =>
      !['text', 'output_text'].includes(part?.type) || typeof part.text !== 'string' || part.text.length > maxBytes)) return null
    content = content.map(part => part.text).join('')
  }
  if (typeof content !== 'string' || content.length > maxBytes || Buffer.byteLength(content, 'utf8') > maxBytes) return null
  const answer = content.trim().replace(/^<think(?:\s[^<>]*)?>[\s\S]*?<\/think\s*>\s*/iu, '').trim()
  return answer && !/<\/?\s*(?:think|analysis)\b|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/iu.test(answer) ? answer : null
}

export const isJsonContentType = value => typeof value === 'string' && /^application\/(?:json|[a-z0-9.+-]+\+json)$/iu.test(value.split(';', 1)[0].trim())

// This is only the existing AstrBot Provider's wire. It cannot change a
// plugin's QQ scope or authorize a tool; the original bridge still owns both.
export function preparePluginModelRequest(llm, body, reasoningEffort = llm?.reasoningEffort) {
  const base = modelBase(llm?.baseUrl)
  if (!base || !body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages) ||
      !isChatModelId(llm?.model) || body.model !== llm.model || !isChatApiKey(llm.apiKey)) return null
  const image = body.messages.some(message => Array.isArray(message?.content) && message.content.some(part => part?.type === 'image_url'))
  const tool = Array.isArray(body.tools) && body.tools.length > 0 ||
    body.messages.some(message => message?.role === 'tool' || Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)
  const capability = image ? 'visionApi' : tool ? 'toolApi' : ''
  const hasOverride = capability && llm.runtimeEnabled !== false && llm[capability] !== undefined && llm[capability] !== false
  const alternate = hasOverride ? capabilityModelRoute(llm, capability) : null
  if (hasOverride && !alternate) return null
  const endpoint = alternate?.endpoint ?? `${base}/chat/completions`, key = alternate?.key ?? llm.apiKey
  const model = alternate?.model ?? llm.model
  const payload = { ...body, model }
  const native = alternate ? alternate.verifiedMode === RUNTIME_NATIVE_THINKING : isNativeFlashChat(base, model)
  const tokenField = native ? 'max_tokens' : alternate?.maxTokenField ?? chatOutputTokenField(llm)
  if (!tokenField) return null
  const tokenLimit = body.max_completion_tokens ?? body.max_tokens
  if (tokenLimit !== undefined) {
    delete payload.max_tokens; delete payload.max_completion_tokens
    payload[tokenField] = tokenLimit
  }
  if (tokenField === 'max_completion_tokens') delete payload.temperature
  if (alternate && !native) { delete payload.thinking; delete payload.reasoning_effort }
  const effort = alternate ? alternate.reasoningEffort : reasoningEffort
  if (effort && (native || !alternate && base === 'https://api.deepseek.com' && model === 'deepseek-v4-pro') && payload.reasoning_effort === undefined)
    payload.reasoning_effort = String(effort)
  const headers = { 'content-type': 'application/json', ...(key === 'local' && isLoopbackUrl(new URL(endpoint)) ? {} : { authorization: `Bearer ${key}` }) }
  return { endpoint, payload, headers }
}
