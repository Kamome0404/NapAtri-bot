// 耳朵：ASR 服务探活/拉起/转写，以及 QQ 语音段取音频。
// 不负责 TTS/RVC/发送。
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFunasrAsr, FUNASR_PROTOCOL } from './funasr-asr.mjs'
const localSpeech = fileURLToPath(new URL('../../tools/gpt-sovits/', import.meta.url))

export function createEars({ cfg = {}, log = () => {}, spawn, call, here, dataDir, execFileSync, sleep = ms => new Promise(r => setTimeout(r, ms)),
  fetchImpl = (...args) => fetch(...args), isCurrent = () => true, verifiedAudio } = {}) {
  const EAR = Object.assign({
    enabled: true,
    url: 'http://127.0.0.1:3022',
    py: join(localSpeech, 'venv312', 'Scripts', 'python.exe'),
    script: join(localSpeech, 'asr_server.py'),
    cwd: localSpeech,
    timeoutMs: 120000,
  }, cfg.ear || {})
  let failUntil = 0
  const strict = EAR.externalOnly === true
  const bridge = !strict || EAR.protocol === undefined || EAR.protocol === 'bridge'
  const native = strict && EAR.protocol === FUNASR_PROTOCOL ? createFunasrAsr({baseUrl:EAR.url,model:EAR.model,
    timeoutMs:EAR.timeoutMs,fetchImpl,isCurrent:()=>EAR.enabled!==false && isCurrent()}) : null
  const current = scope => {
    try { return !strict || isCurrent() && typeof scope?.current === 'function' && scope.current() === true }
    catch { return false }
  }
  async function nativeStatus(scope) {
    if (!native) return null
    if (EAR.enabled===false) return {ok:false,state:'disabled',loaded:false}
    return native.status(scope)
  }

  async function probeEar(scope) {
    if (strict && (EAR.enabled === false || !EAR.url || !isCurrent() || scope!==undefined && !current(scope))) return null
    if (native) {
      const status=await nativeStatus(scope)
      return status?.loaded===true ? status : null
    }
    if (!bridge) return null
    try {
      const r = await fetchImpl(EAR.url + '/health', { signal: AbortSignal.timeout(3000), ...(strict ? {redirect:'error'} : {}) })
      const j = await r.json()
      if (r.ok === false || j?.ok !== true) return null
      return {ok:true, ...(typeof j.loaded === 'boolean' ? {loaded:j.loaded} : {})}
    } catch { return null }
  }
  async function earAlive(scope) { return !!(await probeEar(scope)) }

  async function startEar() {
    if (EAR.enabled === false) return false
    if (await earAlive()) return true
    if (EAR.externalOnly === true) return false
    if (Date.now() < failUntil) return false
    try {
      const port = String(EAR.url).split(':').pop() || '3022'
      spawn(EAR.py, ['-E', '-s', '-B', '-W', 'ignore', '-X', 'utf8', EAR.script, '--port', port], {
        cwd: EAR.cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        detached: true, stdio: 'ignore', windowsHide: true,
      }).unref()
      log('[耳朵] 正在启动语音识别服务…')
      for (let i = 0; i < 45; i++) {
        await sleep(1000)
        if (await earAlive()) { log('[耳朵] 服务就绪'); return true }
      }
      log('[耳朵] 服务启动超时（10 分钟内不再重试）')
      failUntil = Date.now() + 10 * 60 * 1000
      return false
    } catch (e) {
      log('[耳朵] 启动失败（10 分钟内不再重试）：' + String(e.message).slice(0, 60))
      failUntil = Date.now() + 10 * 60 * 1000
      return false
    }
  }

  async function earTranscribe(audio, scope) {
    try {
      if (EAR.enabled === false || !current(scope) || (!native && !bridge)) return ''
      const body = strict ? verifiedAudio?.(audio,false) : audio
      if (!body || !current(scope)) return ''
      if (native) return await native.transcribe(body,scope)
      if (!(await startEar()) || !current(scope)) return ''
      const r = await fetchImpl(EAR.url + '/asr', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(EAR.timeoutMs || 120000), ...(strict ? {redirect:'error'} : {}),
      })
      const j = await r.json()
      if (!current(scope)) return ''
      if (r.ok === false || !j?.ok) { log('[耳朵] 没转出来' + (strict ? '' : '：' + String(j?.msg || '').slice(0,60))); return '' }
      if (strict) return typeof j.text === 'string' ? j.text.trim().slice(0,8000) : ''
      log(`[耳朵] ${j.sec}s 音频 → ${j.ms}ms｜${String(j.text || '').slice(0, 30) || '(空)'}`)
      return String(j.text || '').trim()
    } catch (e) { log('[耳朵] 请求失败' + (strict ? '' : '：' + String(e.message).slice(0,60))); return '' }
  }

  async function recordToAudio(seg, scope) {
    if (strict && (EAR.enabled === false || !current(scope) || !verifiedAudio)) return null
    const d = (seg && seg.data) || {}
    if (strict) {
      // Only use OneBot's converted response; never open media paths supplied by a message.
      const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\s\\/:]/u.test(id)
      const fileId = d.file_id || d.fileId || d.file_uuid
      const requests = [validId(d.file) && {file:d.file,out_format:'wav'}, validId(fileId) && {file_id:fileId,out_format:'wav'}].filter(Boolean)
      if (!requests.length || !await earAlive(scope) || !current(scope)) return null
      for (const params of requests) {
        if (!current(scope)) return null
        try {
          const result = await call('get_record',params,30_000)
          if (!current(scope)) return null
          const audio = result?.retcode === 0 && verifiedAudio(result.data,true)
          if (audio) return audio
        } catch { log('[耳朵] 网关取语音失败。') }
      }
      return null
    }
    let file = String(d.file || '')
    let b64 = ''
    const tries = []
    if (file) tries.push({ file, out_format: 'wav' })
    const fid = d.file_id || d.fileId || d.file_uuid || ''
    if (fid) tries.push({ file_id: String(fid), out_format: 'wav' })
    for (const params of tries) {
      try {
        const r = await call('get_record', params, 30000)
        const data = (r && r.data) || {}
        if (data.base64) { b64 = String(data.base64); break }
        const f = String(data.file || data.path || '')
        if (f) { file = f; break }
      } catch (e) { log('[耳朵] get_record 失败：' + String(e.message).slice(0, 50)) }
    }
    if (b64) return { b64, ext: '.wav' }
    if (file && existsSync(file)) return { file }
    if (file && /^https?:\/\//i.test(file)) {
      try {
        const dl = join(dataDir || join(here, 'data'), `voice-dl-${Date.now()}.audio`)
        execFileSync('curl.exe', ['-sS', '-L', '--fail', '--max-time', '30', '-o', dl, file], { timeout: 35000 })
        if (existsSync(dl) && statSync(dl).size > 1024) return { file: dl }
      } catch (e) { log('[耳朵] 下载语音失败：' + String(e.message).slice(0, 40)) }
    }
    return null
  }

  return { EAR, earAlive, probeEar, nativeStatus, startEar, earTranscribe, recordToAudio }
}
