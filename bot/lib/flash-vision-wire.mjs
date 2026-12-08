// Bounded QQ image read and the existing, fixed DeepSeek multimodal route.
// No file uploads, arbitrary paths, caller-selected endpoints, tools or sends.
import { open, realpath, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { outputTokenBudget } from './model-token-budget.mjs'

const URL = 'https://api.deepseek.com/chat/completions'
const MODEL = 'deepseek-flash'
const QQ_CDN = new Set(['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'q.qlogo.cn', 'gxh.vip.qq.com'])
const QQ_IMAGE_FILE = /^[a-f0-9]{32}(?:\.(?:image|jpe?g|png|gif|webp))?$/iu
const IMAGE_BYTES = 8 * 1024 * 1024
const RESPONSE_BYTES = 64 * 1024

export const qqPictureFile = value => typeof value === 'string' && QQ_IMAGE_FILE.test(value) ? value : ''

export function qqPictureUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 4_096 || /[\s\\]/u.test(value)) return ''
  try {
    const u = new globalThis.URL(value)
    if (u.protocol !== 'https:' || !QQ_CDN.has(u.hostname) || u.port || u.username || u.password || u.hash) return ''
    return u.href
  } catch { return '' }
}

function formatImage(bytes) {
  if (bytes.length >= 16 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['image/png', 'png']
  if (bytes.length >= 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['image/jpeg', 'jpg']
  if (bytes.length >= 14 && /^(?:GIF87a|GIF89a)$/u.test(bytes.subarray(0, 6).toString('ascii'))) return ['image/gif', 'gif']
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ['image/webp', 'webp']
  return null
}

async function bytesFromResponse(response, max, signal) {
  if (!response?.ok || !response.body || response.redirected) {
    try { await response?.body?.cancel() } catch {}
    return null
  }
  const length = response.headers.get('content-length')
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > max)) {
    try { await response.body.cancel() } catch {}
    return null
  }
  const chunks = [], reader = response.body.getReader()
  let n = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) return n ? Buffer.concat(chunks, n) : null
      if (!(value instanceof Uint8Array) || value.byteLength > max - n) return null
      if (value.byteLength) { n += value.byteLength; chunks.push(Buffer.from(value)) }
    }
  } finally { try { void reader.cancel().catch(() => {}) } catch {}; reader.releaseLock() }
}

// The opaque file is exclusively created in the existing media cache. It is
// removed after the description call; the existing TTL cleaner is a backstop.
async function holdLocalPicture(cacheDir, bytes, ext) {
  if (!cacheDir) return null
  const root = await realpath(cacheDir), path = join(root, `flash-turn-${randomUUID()}.${ext}`)
  if (dirname(path) !== root) return null
  const file = await open(path, 'wx', 0o600)
  const release = async () => {
    if (dirname(path) === root && await realpath(root) === root) await unlink(path).catch(() => {})
  }
  try { await file.writeFile(bytes) } catch (e) { await file.close(); await release(); throw e }
  await file.close()
  return release
}

export function createFlashVisionWire({ route, getImage, cacheDir, fetchImpl = fetch } = {}) {
  const available = () => {
    const live = route?.()
    return live?.baseUrl?.replace(/\/$/u, '') === 'https://api.deepseek.com' && live.model === MODEL &&
      typeof live.key === 'string' && /^[\x21-\x7e]{1,4096}$/u.test(live.key)
  }
  async function readImage(image, current, signal) {
    if (!current() || signal.aborted || !available()) return null
    const download = async candidate => {
      const url = qqPictureUrl(candidate)
      if (!url || !current() || signal.aborted) return null
      const r = await fetchImpl(url, { signal, redirect: 'error' })
      const bytes = await bytesFromResponse(r, IMAGE_BYTES, signal)
      const type = bytes && formatImage(bytes)
      return current() && !signal.aborted && type ? { bytes, mime: type[0], ext: type[1] } : null
    }
    const original = qqPictureUrl(image?.url)
    try { const value = await download(original); if (value) return value } catch {}
    // A trusted gateway can refresh its exact image token, but its local
    // file/path field is deliberately never read or sent to the provider.
    const file = qqPictureFile(image?.file)
    if (!current() || signal.aborted || typeof getImage !== 'function' || !file) return null
    try {
      const r = await getImage(file)
      const url = qqPictureUrl(r?.retcode === 0 ? r.data?.url : '')
      return url && url !== original ? await download(url) : null
    } catch { return null }
  }
  async function complete(messages, tokens, current, signal) {
    if (!current() || signal.aborted || !available()) return null
    const { key } = route()
    const r = await fetchImpl(URL, { method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, response_format: { type: 'json_object' },
        stream: false, thinking: { type: 'disabled' }, max_tokens: outputTokenBudget(tokens) }) })
    if (r?.headers?.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      try { await r?.body?.cancel() } catch {}
      return null
    }
    const bytes = await bytesFromResponse(r, RESPONSE_BYTES, signal)
    if (!bytes || !current() || signal.aborted) return null
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const choice = Array.isArray(parsed?.choices) && parsed.choices.length === 1 ? parsed.choices[0] : null
    const m = choice?.message
    if (!(parsed.model === MODEL || /^DeepSeek-V4\.1-Flash(?:-\d{4})?$/iu.test(parsed.model || '')) || choice?.finish_reason !== 'stop' ||
        m?.role !== 'assistant' || m.refusal || m.tool_calls?.length || m.function_call || m.server_tool_calls?.length ||
        typeof m.content !== 'string' || m.content.length > 3_000) return null
    return m.content
  }
  return Object.freeze({ available, readImage, complete, hold: (bytes, ext) => holdLocalPicture(cacheDir, bytes, ext) })
}
