// Ollama 生命周期：探测、杀进程重开、拉起。不碰模型推理/视觉描述。
import { existsSync } from 'node:fs'
import { join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
const legacyHome = join(parse(fileURLToPath(import.meta.url)).root, 'Ollama')

export function createOllamaOps({ cfg = {}, log = () => {}, execFileSync, now = Date.now, fsExists = existsSync } = {}) {
  if (!execFileSync) throw new Error('ollama-ops: execFileSync required')
  let tried = 0

  function ollamaAlive(timeoutSec = 12) {
    try {
      execFileSync('curl.exe', ['-sS', '--max-time', String(timeoutSec), (cfg.vision?.healthUrl || 'http://127.0.0.1:11434/api/version')],
        { encoding: 'utf8', timeout: (timeoutSec + 3) * 1000, windowsHide: true })
      return true
    } catch { return false }
  }

  function ensureOllama(force = false) {
    if (cfg.installation) return ollamaAlive(2)
    if (!force && now() - tried < 5 * 60000) return false
    tried = now()
    const exe = cfg.vision?.ollamaExe || join(legacyHome, 'ollama.exe')
    try {
      if (!fsExists(exe)) { log('[视觉] 找不到 ollama.exe'); return false }
      const serveCmd = cfg.vision?.serveCmd || join(legacyHome, 'serve-with-models.cmd')
      execFileSync('powershell', ['-NoProfile', '-Command',
        `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c "${serveCmd}"' } | Out-Null`],
        { encoding: 'utf8', timeout: 20000, windowsHide: true })
      log('[视觉] Ollama 没在跑，已尝试拉起')
      return true
    } catch (e) {
      log('[视觉] 拉起失败：', String(e.message).slice(0, 60))
      return false
    }
  }

  function recoverOllama() {
    if (cfg.installation) return false
    log('[视觉] Ollama 无响应，杀掉重开')
    try {
      execFileSync('powershell', ['-NoProfile', '-Command', "Get-Process ollama* -ErrorAction SilentlyContinue | Stop-Process -Force; 'ok'"],
        { encoding: 'utf8', timeout: 15000, windowsHide: true })
    } catch {}
    try { execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 2'], { timeout: 8000, windowsHide: true }) } catch {}
    tried = 0
    ensureOllama(true)
    for (let i = 0; i < 20; i++) {
      if (ollamaAlive(4)) { log('[视觉] Ollama 已恢复'); return true }
      try { execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 1'], { timeout: 5000, windowsHide: true }) } catch {}
    }
    log('[视觉] Ollama 恢复失败')
    return false
  }

  return { ollamaAlive, ensureOllama, recoverOllama }
}

const localModel = name => typeof name === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_./:-]{0,127}$/u.test(name)
const safeOllamaBase = value => typeof value === 'string' && /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/u.test(value)
const checkSize = (v,d,min,max) => Number.isFinite(v) && v>=min && v<=max ? Math.floor(v) : d
const note = {disabled:'未启用',unbound:'未绑定有效本机 Ollama 地址',offline:'外部模型服务不可达',
  'status-unavailable':'服务可达，模型清单或加载状态未确认','model-missing':'已绑定的模型未安装','not-loaded':'模型可按需加载',ready:'已就绪'}

// External Ollama's native vision API, not its distinct OpenAI-compatible text API.
// This port never supervises processes and never unloads any model.
export function createPortableOllama({enabled=true,baseUrl='',model,fastModel,timeoutMs,maxSide,fetchImpl=fetch,getVision}={}) {
  const base = safeOllamaBase(baseUrl) ? baseUrl : ''
  const ids = () => {
    const row = getVision?.() || {}
    const m = row.model ?? model, f = row.fastModel ?? fastModel
    return {main:localModel(m)?m:'qwen2.5vl:7b',fast:localModel(f)?f:'qwen2.5vl:3b'}
  }
  const allowed = name => { const {main,fast} = ids(); return name===main || name===fast }
  const timeout = checkSize(timeoutMs,180000,500,180000)
  async function json(route, options = {}, ms = 4000) {
    if (!enabled || !base) return null
    try {
      const r = await fetchImpl(base + route,{...options,redirect:'error',signal:AbortSignal.timeout(ms)})
      if (!r.ok || r.redirected) return null
      const len = Number(r.headers?.get('content-length'))
      if (len > 2_000_000) { await r.body?.cancel(); return null }
      const value = await r.json()
      return value && typeof value==='object' && !Array.isArray(value) && !value.error ? value : null
    } catch { return null }
  }
  const ensure = async () => {
    const v = await json('/api/version')
    return typeof v?.version === 'string' && !!v.version.trim() && v.version.length < 128
  }
  const modelRows = (j,loaded=false) => j && Array.isArray(j.models) ? j.models.slice(0,300).flatMap(row => {
    const name = row?.name || row?.model
    if (!localModel(name)) return []
    const size = loaded ? row.size_vram : row.size
    const gb = +((Number.isFinite(size) && size>0 ? size : 0)/1e9).toFixed(2)
    return [{name,sizeGB:gb,...(loaded?{vramGB:gb}:{})}]
  }) : null
  async function status() {
    const {main,fast} = ids()
    const common = {enabled,alive:false,model:main,fast,modelInstalled:false,loaded:false,models:[],loadedList:[],
      timeoutSec:Math.round(timeout/1000),maxSide:checkSize(maxSide,2048,64,8192),baseUrl:base}
    const result = (state,fields = {}) => ({...common,...fields,ok:state==='not-loaded'||state==='ready',state,reason:note[state]})
    if (!enabled) return result('disabled')
    if (!base) return result('unbound')
    if (!await ensure()) return result('offline')
    const [available, active] = await Promise.all([json('/api/tags'),json('/api/ps')])
    const models = modelRows(available), loadedList = modelRows(active,true)
    const modelInstalled = models?.some(x=>x.name===main || !main.includes(':') && x.name===main+':latest') ?? false
    const loaded = loadedList?.some(x=>x.name===main || !main.includes(':') && x.name===main+':latest') ?? false
    const fields={alive:true,models:models||[],loadedList:loadedList||[],modelInstalled,loaded,tagsKnown:models!==null,loadedKnown:loadedList!==null}
    return result(!models || !loadedList ? 'status-unavailable' : !modelInstalled ? 'model-missing' : loaded ? 'ready' : 'not-loaded', fields)
  }
  async function models() {
    const d = await status()
    return {...d,current:d.model,list:[...new Set([...d.models.map(x=>x.name),d.model,d.fast])],loaded:d.loadedList.map(x=>x.name)}
  }
  async function generate(payload,{timeoutMs}={}) {
    if (!enabled || !base || !payload || !allowed(payload.model)) return null
    let {model,prompt,images,options,keep_alive} = payload
    if (typeof prompt==='string' && prompt.length>16_000) return null
    if (images !== undefined && (!Array.isArray(images) || images.length>4 ||
        images.some(s=>typeof s!=='string' || !s || s.length>12*1024*1024))) return null
    if (keep_alive !== undefined && !/^(?:[1-9][0-9]{0,2}s|[1-9][0-9]?m)$/u.test(String(keep_alive))) {
      // The source preset uses keepAlive="0". For a real look, use the external provider's
      // policy instead of requesting eviction. Never forward a bare unload as a warm-up.
      if (!(images?.length || typeof prompt==='string' && prompt.trim())) return null
      keep_alive = undefined
    }
    return json('/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model,prompt,images,options,keep_alive,stream:false})},
      checkSize(timeoutMs,timeout,500,180000))
  }
  async function warm(name=ids().main) {
    if (!allowed(name)) return {ok:false,msg:'仅可加载此安装所选视觉模型。'}
    if (!enabled || !base) return {ok:false,msg:'未启用或未绑定外部 Ollama。'}
    const list = modelRows(await json('/api/tags'))
    if (!list?.some(row=>row.name===name || !name.includes(':') && row.name===name+':latest')) return {ok:false,msg:'未确认所选视觉模型已安装。'}
    const got = await generate({model:name,prompt:'',keep_alive:'10m'},{timeoutMs:120000})
    const ok = got?.done === true
    return {ok,msg:ok?'所选模型加载请求已确认。':'所选模型加载未确认。'}
  }
  return Object.freeze({ensure,status,models,warm,load:warm,generate})
}
