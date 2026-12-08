// 视觉辅助：分块看细节、换模型前卸载显存。不碰 visionDescribe 主流程。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { outputTokenBudget } from './model-token-budget.mjs'
import { buildGroupThread } from './group-thread.mjs'

export const asksToLookAtImage = text => /看图|看看|看下|瞄一眼|瞅瞅|这张图|那张图|这图|那图|图上|图里|图片里|截图上|截图里|这是什么|这是谁|图是啥|什么图|啥意思|什么意思|谁啊|认识这个|认得出|记录|记住|保存|记一下|样貌|长相|存下来/.test(String(text || ''))

// Admission veto only. The original compose path still owns all recognition,
// quotas and source checks, including a cached description or missing quote.
export function groupTextNeedsLegacyVision({ items = [], target, selfId, now = Date.now(), glanceRate = 0, explicitOnly = false,
  sourceCurrent = row => !row._replySourceRevoked, named = value => /亚托莉|托莉|小托|atri/i.test(value) } = {}) {
  if (!target || !Array.isArray(items)) return false
  const current = items.findLast(row => row && String(row.msgId || '') === String(target.msgId || ''))
  const replyId = target._replyMessageId ?? current?.replyId ?? ''
  const quoted = replyId ? items.findLast(row => row && String(row.msgId || '') === replyId && sourceCurrent(row)) : null
  if (selectReplyImage({ current, replyId, quoted })) return true
  const asked = asksToLookAtImage(target.text)
  if (replyId) return explicitOnly ? !quoted && asked : asked // preserve the original unverified-quote response
  const requested = asked && (!explicitOnly || /图片|截图|照片|表情包|看图|图里|图上|[这那](?:张|幅)?图/u.test(String(target.text || '')))
  const addressed = !!(target.called || target.calledOnly || target.answeringMe || target.owner ||
    /点名|对话中|延续|主人说话|接她的话|@了我|只@没说/.test(String(target._reason || '')) || named(String(target.text || '')))
  if (!(target.answeringMe || addressed)) return false
  const nearby = buildGroupThread({ items, target, selfId, now }).slice(-10).filter(row => sourceCurrent(row) &&
    (!row.at || !current?.at || row.at <= current.at) && now - (row.at || 0) < 5 * 60_000)
  const lastSix = items.slice(-6)
  const nearbyImage = nearby.some(row => row.images?.length && lastSix.includes(row))
  const recentImage = nearby.findLast(row => row.images?.length)
  const mayLook = (!explicitOnly && target.answeringMe) || (nearbyImage && (requested ||
    (!explicitOnly && glanceRate > 0 && recentImage && now - recentImage.at < 3 * 60_000)))
  return !!selectReplyImage({ nearby, mayLook })
}

// Origin is independent of the old look budget. An explicit but missing quote
// never points at the newest unrelated image. Reuse a description without a new look.
export function selectReplyImage({ current, replyId, quoted, nearby = [], mayLook = false } = {}) {
  const hasImage = row => !!(row?.images?.length || row?._imageAttached)
  if (hasImage(current)) return { row: current, source: '本轮附图', mayDescribe: mayLook }
  if (replyId) return hasImage(quoted) ? { row: quoted, source: '本轮引用图', mayDescribe: mayLook && nearby.includes(quoted) } : null
  const row = mayLook ? nearby.findLast(hasImage) : null
  return row ? { row, source: '同一会话前面的图，不是本轮附图', mayDescribe: true } : null
}

// Present evidence only; a model/OCR failure is not evidence that an image is blurry.
export function visionReplyReference(source, { description, attempted = false, imageCount = 1 } = {}) {
  const text = typeof description === 'string' ? description.trim() : ''
  return {
    来源: source,
    范围: imageCount > 1 ? '只涉及第一张；其他图未核对' : '只涉及这一张',
    状态: text ? '有画面描述' : attempted ? '本次未得到可用描述，原因未确认' : '本轮未读到该图',
    ...(text ? { 描述: text } : {}),
  }
}

export function createVisionHelpers({ cfg = {}, here, log = () => {}, execFileSync, safeDel, imageCacheDir, fetchImpl = fetch, ollamaPort } = {}) {
  if (!here || !execFileSync) throw new Error('vision-helpers: here/execFileSync required')

  async function visionTiles(imgPath, V = {}) {
    if (cfg.installation && !ollamaPort) return ''
    try {
      const pyExe = V.pythonPath || 'python'
      const outDir = join(imageCacheDir, 'tiles')
      const fs = await import('node:fs')
      try { fs.mkdirSync(outDir, { recursive: true }) } catch {}
      const outs = execFileSync(pyExe, [join(here, 'lib', 'tile.py'), imgPath, outDir, String(V.tileMaxSide ?? 900)],
        { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim().split(/\r?\n/).filter(Boolean)
      const bits = []
      for (const p of outs.slice(0, 4)) {
        try {
          const b64 = readFileSync(p.trim()).toString('base64')
          const payload = {
            model: V.model || 'qwen2.5vl:3b',
            prompt: '仔细看这一小块图：有什么、什么颜色、上面有没有字（有就一字不漏照抄）。看不清就说看不清。不超过 80 字。',
            images: [b64], stream: false,
            options: { num_predict: outputTokenBudget(100), temperature: 0.1 }
          }
          const j = ollamaPort ? await ollamaPort.generate(payload,{timeoutMs:60_000}) : JSON.parse(execFileSync('curl.exe', ['-sS', '--max-time', '60', '-H', 'content-type: application/json',
            '--data-binary', '@-', '-X', 'POST', `${V.baseUrl || 'http://127.0.0.1:11434'}/api/generate`],
            { input: JSON.stringify(payload), encoding: 'utf8', timeout: 65000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }))
          const d = String(j?.response || '').replace(/\s+/g, ' ').trim()
          if (d && !/看不清|无法/.test(d)) bits.push(d)
        } catch {}
      }
      for (const p of outs) safeDel?.(p)
      return bits.join('；').slice(0, 500)
    } catch (e) {
      log('[视觉] 分块失败：', String(e.message).slice(0, 40))
      return ''
    }
  }

  async function ensureOnlyModel(target) {
    if (cfg.installation) return // The installer does not own models in another service.
    const V = cfg.vision || {}
    try {
      const r = await fetchImpl('http://127.0.0.1:11434/api/ps', { signal: AbortSignal.timeout(6000) })
      const j = await r.json()
      const loaded = (j.models || []).map(m => m.name)
      if (V.singleModelInVram === false) return
      for (const m of loaded) {
        if (m === target) continue
        try {
          await fetchImpl('http://127.0.0.1:11434/api/generate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: m, keep_alive: 0, prompt: '' }),
            signal: AbortSignal.timeout(15000),
          })
          log(`[视觉] 换模型，先卸掉 ${m}`)
        } catch {}
      }
    } catch {}
  }

  return { visionTiles, ensureOnlyModel }
}
