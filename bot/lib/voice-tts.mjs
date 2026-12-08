// TTS 主链：GPT-SoVITS 常驻服务探活/启动/初始化/合成、等待就绪、一次性兜底。
// 不包含 RVC、哼唱、发送、归档。
import { existsSync } from 'node:fs'

const START_MS = 25_000
const AUTO_TOTAL_MS = 60_000
const positiveMs = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? Math.min(value, 180_000) : fallback

export function createVoiceTts({
  VOICE = {}, log = () => {}, spawn, beforeStart, freeVram = async () => true,
  rvcBusy = () => false, globalObj = globalThis, sleep = ms => new Promise(r => setTimeout(r, ms)),
  fetchImpl = (...args) => fetch(...args), clock = () => performance.now(), stageAudio,
} = {}) {
  const base = () => VOICE.serverUrl || 'http://127.0.0.1:3021'
  const left = until => Math.max(0, Math.ceil(until - clock()))
  let child, startFlight, initFlight, oneShotActive = false, externalSayInFlight = false

  function usedNow() { if (!VOICE.externalOnly) try { globalObj.__voiceLastUsedAt = Date.now() } catch {} }

  // A caller with a short reply deadline may leave a local start in progress,
  // but an expired caller has no file to send and cannot start a fallback.
  async function before(until, work, fallback) {
    const delay = left(until)
    if (!delay) return fallback
    let timer
    try {
      return await Promise.race([Promise.resolve().then(work).catch(() => fallback),
        new Promise(resolve => { timer = setTimeout(resolve, delay, fallback) })])
    } finally { clearTimeout(timer) }
  }

  async function status(until = clock() + 3000) {
    if (VOICE.externalOnly && (!VOICE.enabled || !VOICE.serverUrl)) return null
    const ms = Math.min(left(until), 3000)
    if (!ms) return null
    try {
      const r = await fetchImpl(base() + '/health', { signal: AbortSignal.timeout(ms), redirect: 'error' })
      const j = await r.json()
      return r.ok !== false && j?.ok === true ? j : null
    } catch { return null }
  }
  async function voiceServerAlive() { return !!(await status()) }
  async function probeVoice() {
    const j = await status()
    return j && {ok:true,loaded:j.loaded===true,loading:j.loading===true}
  }

  function voiceServerInit() {
    if (VOICE.externalOnly && (!VOICE.enabled || !VOICE.serverUrl || rvcBusy())) return Promise.resolve({ok:false})
    if (initFlight) return initFlight
    initFlight = (async () => {
      try {
        const r = await fetchImpl(base() + '/init', { method: 'POST', signal: AbortSignal.timeout(180000), redirect: 'error' })
        const j = await r.json()
        return VOICE.externalOnly ? {ok:r.ok !== false && j?.ok === true,loaded:j?.loaded === true} : j
      } catch (e) { return { ok: false, msg: VOICE.externalOnly ? '外部语音初始化不可用。' : String(e.message).slice(0, 80) } }
    })().finally(() => { initFlight = null })
    return initFlight
  }

  function envForVoice() {
    return {
      ...process.env,
      PYTHONIOENCODING: 'utf-8', PYTHONFAULTHANDLER: '1',
      OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1',
      TMP: VOICE.cwd + '\\tmp', TEMP: VOICE.cwd + '\\tmp',
      PATH: VOICE.cwd + '\\bin;' + (process.env.PATH || ''),
      PYTHONPATH: VOICE.cwd + '\\GPT-SoVITS-main;' + VOICE.cwd + '\\GPT-SoVITS-main\\GPT_SoVITS',
      HF_ENDPOINT: 'https://hf-mirror.com',
      NLTK_DATA: VOICE.cwd + '\\GPT-SoVITS-main\\runtime\\nltk_data',
      bert_path: VOICE.cwd + '\\GPT-SoVITS-main\\GPT_SoVITS\\pretrained_models\\chinese-roberta-wwm-ext-large',
      cnhubert_base_path: VOICE.cwd + '\\GPT-SoVITS-main\\GPT_SoVITS\\pretrained_models\\chinese-hubert-base',
    }
  }

  function startVoiceServer() {
    if (startFlight) return startFlight
    startFlight = (async () => {
      const until = clock() + START_MS
      if (await status(until)) return true
      if (VOICE.externalOnly || oneShotActive) return false
      if (rvcBusy()) { log('[语音] RVC 转换中，先不启动语音服务（抢显存）'); return false }
      if (!child || child.exited) {
        if (typeof beforeStart === 'function') await before(until, beforeStart, null)
        if (!left(until) || rvcBusy()) return false
        if (await status(until)) return true
        if (!left(until)) return false
        const p = spawn(VOICE.serverPy || VOICE.py, [VOICE.serverScript], { cwd: VOICE.cwd,
          env: { ...envForVoice(), VOICE_AUTO_INIT: VOICE.autoInit === false ? '0' : '1' },
          detached: true, stdio: 'ignore', windowsHide: true })
        const owner = child = { exited: false, nativeFailure: false }
        const close = (code, signal) => {
          if (owner.exited) return
          owner.exited = true
          owner.nativeFailure = Number.isInteger(code) && (code >>> 0) === 0xc0000005
          if (code !== 0) log(`[语音] 常驻进程退出：code=${code ?? '-'} signal=${signal || '-'}${owner.nativeFailure ? '（原生访问冲突）' : ''}`)
        }
        p.once('exit', close)
        p.once('error', e => { close(null); log('[语音] 启动进程错误：', String(e.code || e.message).slice(0, 80)) })
        p.unref()
        usedNow()
        log('[语音] 正在启动常驻语音服务…')
      }
      const owner = child
      while (!owner.exited && left(until)) {
        const h = await status(until)
        if (owner.exited) return false
        if (h) { log(h.loaded ? '[语音] 服务和模型已就绪' : '[语音] 服务已监听，等待模型加载'); return true }
        await sleep(Math.min(750, left(until)))
      }
      if (!owner.exited) log('[语音] 服务启动超时')
      return false
    })().catch(e => { log('[语音] 启动服务失败：', String(e.message).slice(0, 80)); return false })
      .finally(() => { startFlight = null })
    return startFlight
  }

  async function voiceServiceRequest(route, payload, timeoutMs) {
    if (VOICE.externalOnly && (!VOICE.enabled || !VOICE.serverUrl || rvcBusy() || externalSayInFlight || typeof stageAudio !== 'function')) return ''
    const at = Date.now()
    if (VOICE.externalOnly) externalSayInFlight = true
    try {
      usedNow()
      const ms = positiveMs(timeoutMs, positiveMs(VOICE.timeoutMs, 180_000))
      const r = await fetchImpl(base() + route, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
        body: JSON.stringify(payload), signal: AbortSignal.timeout(ms),
      })
      const j = await r.json()
      if (r.ok !== false && j?.ok === true && typeof j.file === 'string' && j.file) {
        if (VOICE.externalOnly) return stageAudio(j.file, at)
        if (existsSync(j.file)) {
          usedNow()
          log(`[语音] 服务合成完成 ${j.sec}s / ${j.audioSec}s`)
          return j.file
        }
      }
      if (!VOICE.externalOnly && j?.msg) log('[语音] 服务报错：' + String(j.msg).slice(0, 120))
      return ''
    } catch (e) { log('[语音] 服务调用失败' + (VOICE.externalOnly ? '。' : '：' + String(e.message).slice(0, 60))); return '' }
    finally { if (VOICE.externalOnly) externalSayInFlight = false }
  }
  function voiceServiceSay(text, emotion = '', { timeoutMs } = {}) {
    if (!VOICE.externalOnly) return voiceServiceRequest('/say',{text,emotion:emotion || 'neutral'},timeoutMs)
    const clean = cleanVoiceSayText(text)
    if (!clean) return Promise.resolve('')
    const color = typeof emotion === 'string' && /^[a-z_-]{1,24}$/u.test(emotion) ? emotion : 'neutral'
    return voiceServiceRequest('/say',{text:clean,emotion:color},timeoutMs)
  }
  function voiceServiceSing(text, melody, { timeoutMs } = {}) {
    return voiceServiceRequest('/sing',{text,melody},timeoutMs)
  }

  async function waitVoiceReady(ms = 180_000) {
    const until = clock() + ms, owner = child?.exited ? null : child
    let missed = 0, nudged = false
    while (left(until)) {
      if (owner?.exited) return false
      const h = await status(until)
      if (!left(until) || owner?.exited) return false
      if (h) {
        missed = 0
        if (h.loaded === true) return true
        if (h.loading !== true && h.lastError) {
          log('[语音] 模型加载失败' + (VOICE.externalOnly ? '。' : '：' + String(h.lastError).slice(0,120)))
          return false
        }
        if (h.loading !== true && !nudged && VOICE.autoInit !== false) {
          nudged = true
          // Do not block the readiness check on /init or repeatedly interrupt
          // a startup already in progress. Its local work cannot send a reply.
          void voiceServerInit()
        }
      } else if (++missed >= 2) {
        log('[语音] 服务已退出或不可达，停止等待模型')
        return false
      }
      await sleep(Math.min(750, left(until)))
    }
    return false
  }

  async function ensureVoiceReady(maxMs = 200_000) {
    if (!(maxMs > 0)) return false
    const until = clock() + maxMs
    const alive = await status(until)
    if (VOICE.autoInit === false) return !!alive
    if (alive?.loaded === true) return true
    if (!alive && !(await before(until, startVoiceServer, false))) return false
    return waitVoiceReady(left(until))
  }

  function cleanVoiceSayText(text, maxChars = VOICE.maxChars) {
    return String(text || '').replace(/<sticker:[^>]*>/g, '').trim().slice(0, maxChars)
  }

  async function synthVoice(text, emotion = '', { automatic = false, budgetMs } = {}) {
    if (!VOICE.enabled || (VOICE.externalOnly && rvcBusy())) return ''
    const t = cleanVoiceSayText(text, VOICE.maxChars)
    if (!t) return ''
    const t0 = clock(), until = t0 + (automatic
      ? Math.min(AUTO_TOTAL_MS, positiveMs(budgetMs, AUTO_TOTAL_MS)) : positiveMs(budgetMs, 260_000))
    const readyBy = automatic ? until : Math.min(until, t0 + 200_000)
    const ready = await before(readyBy, async () => {
      await freeVram()
      return ensureVoiceReady(left(readyBy))
    }, false)
    if (ready) {
      const maxAttempts = automatic ? 1 : 3
      for (let attempt = 1; attempt <= maxAttempts && left(until); attempt++) {
        const f = await before(until, () => {
          const remaining = left(until)
          return remaining ? voiceServiceSay(t, emotion,
            { timeoutMs: Math.min(remaining, positiveMs(VOICE.timeoutMs, 180_000)) }) : ''
        }, '')
        if (f && left(until)) return f
        if (attempt >= maxAttempts || !left(until)) break
        if (!await before(until, () => waitVoiceReady(Math.min(5_000, left(until))), false)) break
        await sleep(Math.min(3_000, left(until)))
      }
    }
    if (automatic) {
      log(ready ? '[语音] 本轮自动合成未完成，让路给文字' : '[语音] 本轮自动语音未等到模型，让路给文字')
      return ''
    }
    if (VOICE.externalOnly) return ''
    // Do not open another large model while the resident service is still
    // running or has just died with the same native fault.
    const mayUseOneShot = () => !!left(until) && !startFlight && !oneShotActive &&
      (!child || (child.exited && !child.nativeFailure)) && !rvcBusy()
    if (!mayUseOneShot() || await status(until) || !mayUseOneShot()) return ''
    oneShotActive = true
    log('[语音] 常驻服务未启动，尝试一次性进程')
    return new Promise(resolve => {
      const p = spawn(VOICE.py, [VOICE.script, t], { cwd: VOICE.cwd, env: envForVoice(), windowsHide: true })
      let out = '', settled = false
      const finish = file => { if (!settled) { settled = true; clearTimeout(timer); resolve(file) } }
      const timer = setTimeout(() => {
        try { p.kill() } catch {}
        log('[语音] 一次性合成超时')
        finish('')
      }, Math.min(left(until), positiveMs(VOICE.timeoutMs, 180_000)))
      const capture = d => { out = (out + d.toString('utf8')).slice(-12_000) }
      p.stdout?.on('data', capture)
      p.stderr?.on('data', capture)
      p.once('error', e => { if (!settled) log('[语音] 一次性进程错误：' + String(e.code || e.message).slice(0, 80)); finish('') })
      p.once('close', (code, signal) => {
        if (settled) return
        const m = out.match(/\[合成\][^\n]*?→\s*(\S+\.wav)/)
        if (code === 0 && m && existsSync(m[1])) {
          usedNow()
          log(`[语音] 合成好了：${m[1].split('\\').pop()}`)
          finish(m[1])
        } else {
          const reason = out.split('\n').findLast(line => /Error|Traceback|fatal exception/i.test(line))
          log(`[语音] 一次性合成失败：code=${code ?? '-'} signal=${signal || '-'} ${reason?.slice(0, 80) || '未生成音频'}`)
          finish('')
        }
      })
    }).catch(e => { log('[语音] 一次性启动失败：' + String(e.message).slice(0, 80)); return '' })
      .finally(() => { oneShotActive = false })
  }

  return { voiceServerAlive, probeVoice, voiceServerInit, startVoiceServer, voiceServiceSay, voiceServiceSing,
    waitVoiceReady, ensureVoiceReady, synthVoice, cleanVoiceSayText }
}
