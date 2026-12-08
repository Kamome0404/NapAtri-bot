// 视觉描述主流程：拉起 Ollama → 取原图/压缩 → 描述 → 分块/OCR 补充 → 缓存。
// 不碰语音、发送、群聊寻址。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { outputTokenBudget } from './model-token-budget.mjs'

export function createVisionDescribe({
  cfg = {}, log = () => {}, execFileSync, here,
  call, keepOriginal, compressLocal, fetchAndCompress, cacheFile, safeDel, cleanupCache,
  imgKey, stickerTtlMs, dimCache, descCache, ocrPaddle, ocrPath, visionTiles, ensureOnlyModel,
  OLLAMA, ollamaAlive, recoverOllama, ensureOllama, permRememberQueued, globalObj = globalThis, uaImg, stopVoice,
  ollamaPort,
} = {}) {
  if (!execFileSync || !here) throw new Error('vision-describe: missing deps')
  let ollamaFailStreak = 0

  async function visionDescribe(img, ask = '', opts = {}) {
    const V = cfg.vision || {}
    if (!V.enabled || cfg.installation && !ollamaPort) return ''
    const USE_MODEL = opts.model || V.model || 'qwen2.5vl:7b'
    if (ollamaPort) {
      try { if (!(await ollamaPort.ensure())) return '' } catch { return '' }
    } else {
      try { if (typeof stopVoice === 'function') await stopVoice() } catch {}
      try { if (!(await OLLAMA.ensure('看图'))) { log('[Ollama] 没起来，这张看不成了'); return '' } } catch {}
      await ensureOnlyModel(USE_MODEL)
    }
    const url = typeof img === 'string' ? img : (img && img.url) || ''
    const file = (img && img.file) || ''
    const key = (img && img.key) || ''
    const ck = imgKey(key || String(url).split('?')[0])
    const cachedDesc = descCache.get(ck)
    const descTtl = (img && img.kind === 'sticker') ? stickerTtlMs() : (V.cacheTtlMin ?? 60) * 60000
    if (cachedDesc && Date.now() - cachedDesc.ts < descTtl) {
      log(`描述缓存命中（${Math.round((Date.now() - cachedDesc.ts) / 60000)} 分钟前看过）`)
      return cachedDesc.text
    }
    try {
      let localOrig = ''
      if (file) {
        try {
          const r = await call('get_image', { file })
          const f2 = r && r.data && (r.data.file || r.data.path)
          if (f2 && existsSync(String(f2))) {
            log(`[视觉] 拿到原图 ${Math.round(statSync(String(f2)).size / 1024)}KB`)
            const kept = keepOriginal(String(f2), key)
            localOrig = kept || String(f2)
          } else if (r && r.data && r.data.url) {
            try {
              const tmpDl = cacheFile('orig-dl', '.img')
              execFileSync('curl.exe', ['-sS', '-L', '--fail', '--max-time', '30', '-A', uaImg, '-o', tmpDl, String(r.data.url)],
                { timeout: 35000, windowsHide: true })
              const kept = keepOriginal(tmpDl, key)
              safeDel(tmpDl)
              if (kept) localOrig = kept
            } catch (e2) { log('[视觉] 下载原图失败：', String(e2.message).slice(0, 40)) }
          }
        } catch (e) { log('[视觉] get_image 失败：', String(e.message).slice(0, 40)) }
      }
      const kind2 = (img && img.kind) || 'image'
      const got = localOrig
        ? compressLocal(localOrig, key)
        : fetchAndCompress(url, 'vision', key, kind2)
      if (!got.hit) log(`看图压缩 ${got.beforeKB}KB → ${got.afterKB}KB`)
      const dim = got.dim || dimCache.get(key) || ''
      const b64 = readFileSync(got.path).toString('base64')
      const payload = {
        model: ollamaPort ? USE_MODEL : V.model || 'qwen2.5vl:3b',
        prompt: (V.prompt || '用中文看图，按这个顺序说：1) 画面主体是什么 2) 关键细节（颜色、数量、位置、动作）3) 图上的文字，逐字照抄 4) 只有确实模糊时才写「看不清」，能认出多少写多少。总共不超过 120 字。'),
        images: [b64],
        stream: false,
        options: Object.assign({ num_predict: outputTokenBudget(V.numPredict ?? 460), temperature: 0.1 }, (V.numCtx ? { num_ctx: V.numCtx } : {})),
        keep_alive: (V.keepAlive !== undefined ? V.keepAlive : '5m'),
      }
      const j = ollamaPort ? await ollamaPort.generate(payload,{timeoutMs:V.timeoutMs ?? 90000}) : JSON.parse(execFileSync('curl.exe', [
        '-sS', '--max-time', String(Math.floor((V.timeoutMs ?? 90000) / 1000)),
        '-H', 'content-type: application/json', '--data-binary', '@-', '-X', 'POST',
        `${V.baseUrl || 'http://127.0.0.1:11434'}/api/generate`
      ], { input: JSON.stringify(payload), encoding: 'utf8', timeout: (V.timeoutMs ?? 90000) + 10000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }))
      const d = String(j?.response || '').replace(/\s+/g, ' ').trim()
      if (d) {
        const text = d.slice(0, V.maxChars ?? 1200)
        let text2 = text
        let extreme = false
        try {
          const mm = String(dim || '').match(/(\d+)x(\d+)/)
          if (mm) {
            const w = Number(mm[1]), h = Number(mm[2])
            extreme = Math.max(w, h) / Math.max(1, Math.min(w, h)) > 2.2 || w > (V.tileWhenWider ?? 2600)
          }
        } catch {}
        const wantDetail = extreme || new RegExp(V.detailKeywords || '看|字|细节|写|什么').test(String(ask || ''))
        const short = text2.length < 12 || /看不清|不清晰|模糊|无法辨认/.test(text2)
        if (wantDetail || short) {
          const extra = await visionTiles(got.path, ollamaPort ? {...V,model:USE_MODEL} : V)
          if (extra) {
            text2 = `${text2}\n【细节补充】${extra}`.slice(0, V.maxChars ?? 1200)
            log('[视觉] 已补充细节块')
          }
        }
        try {
          const ocrSrc = localOrig || got.path
          let ocrTxt = String(ocrPaddle(ocrSrc) || '').replace(/[ \t]+/g, ' ').trim()
          if (!ocrTxt) ocrTxt = String(ocrPath(ocrSrc) || '').replace(/\s+/g, ' ').trim()
          if (ocrTxt.length >= 6 && !text2.includes(ocrTxt.slice(0, 8))) {
            text2 = `${text2}\n【OCR 原文】${ocrTxt.slice(0, 800)}`
            log(`[视觉] OCR 补了 ${ocrTxt.length} 字原文`)
          }
        } catch (e) { log('[视觉] OCR 失败：', String(e.message).slice(0, 30)) }
        descCache.set(ck, { ts: Date.now(), text: text2 })
        try { permRememberQueued({ type: 'vision', text: String(text2 || '').slice(0, 200) }) } catch {}
        if (descCache.size > 300) descCache.clear()
        log('看图：' + text2.slice(0, 40))
        return text2
      }
      return ''
    } catch (e) {
      if (ollamaPort) { log('[视觉] 本机看图不可用，本轮跳过。'); return '' }
      const msg = String(e.message || '')
      if (/curl|--fail|Failed to connect|28|404|403/i.test(msg)) {
        try { globalObj.__lastVisionFail = 'download' } catch {}
      }
      if (/(timed out|timeout|28|empty|无响应)/i.test(msg)) {
        ollamaFailStreak += 1
        if (ollamaFailStreak >= 2 && !ollamaAlive(12)) recoverOllama()
        else log(`[视觉] 这次超时（连续 ${ollamaFailStreak} 次），先不重启`)
      } else if (/ECONNREFUSED|10061|Failed to connect/i.test(msg)) {
        ollamaFailStreak += 1
        recoverOllama()
      }
      if (/ECONNREFUSED|10061|Failed to connect|connect/i.test(msg) && ensureOllama()) {
        try {
          execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 5'], { timeout: 10000, windowsHide: true })
          const got2 = fetchAndCompress(url, 'vision', key)
          const b64b = readFileSync(got2.path).toString('base64')
          const body2 = JSON.stringify({ model: V.model || 'qwen2.5vl:3b',
            prompt: '用中文简短描述这张图：画的是什么、气氛如何、有没有文字。不超过 60 字。',
            images: [b64b], stream: false, options: { num_predict: outputTokenBudget(120) } })
          const out2 = execFileSync('curl.exe', ['-sS', '--max-time', '60', '-H', 'content-type: application/json',
            '--data-binary', '@-', '-X', 'POST', `${V.baseUrl || 'http://127.0.0.1:11434'}/api/generate`],
            { input: body2, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 70000, windowsHide: true })
          const d2 = String(JSON.parse(out2).response || '').trim()
          if (d2) { log('[视觉] 拉起后成功：' + d2.slice(0, 30)); return d2.slice(0, V.maxChars ?? 300) }
        } catch (e2) { log('[视觉] 重试仍失败：', String(e2.message).slice(0, 50)) }
      }
      log('看图失败：', msg.slice(0, 60))
      return ''
    } finally {
      cleanupCache()
    }
  }

  return { visionDescribe }
}
